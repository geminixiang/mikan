import { openGithubOperator, operatorOffices } from "../office/operator-view.js";
import { pinOperatorInstallation } from "../env-manifest.js";
import { pinRegistryFiles } from "./state-files.js";
import { confirm } from "@clack/prompts";
import { errorMessage } from "../unknown-values.js";
import { GithubClient } from "../adapters/github/client.js";
import { cliProgram } from "./arg-grammar.js";
interface GithubOperator {
  token: string | undefined;
  open(): ReturnType<typeof openGithubOperator>;
}

async function rebindGithub(operator: GithubOperator | undefined) {
  if (!operator) throw new Error("Missing bound GitHub operator");
  const view = operator.open();
  try {
    const check = view.check;
    const liveAccount = async () => {
      check();
      const { token } = operator;
      if (!token) throw new Error("Missing GitHub transport token");
      const account = await new GithubClient({ token }).getAuthenticatedUser();
      if (!Number.isSafeInteger(account.id) || account.id <= 0 || !account.login?.trim())
        throw new Error("Invalid authenticated GitHub account");
      return account;
    };
    const account = await liveAccount();
    check();
    const proposal = view.prepare(account);
    if (!proposal) {
      console.log("No GitHub offices need rebinding.");
      return 0;
    }
    if (
      (await confirm({
        message: `Rebind GitHub offices from ${proposal.old} to ${account.login} (ID ${account.id})?\n${proposal.offices.join("\n")}`,
        initialValue: false,
      })) !== true
    )
      return 1;
    const verified = await liveAccount();
    if (verified.id !== account.id)
      throw new Error("GitHub account ID changed during confirmation");
    check();
    if (!proposal.apply(verified))
      throw new Error("GitHub office bindings changed during confirmation");
    return 0;
  } finally {
    view.close();
  }
}
export async function runOfficeCommand(
  argv: string[],
  view: ReturnType<typeof operatorOffices>,
  operator?: GithubOperator,
): Promise<number> {
  const { subcommand, run } = cliProgram("mikan office", "Inspect conversation offices");
  subcommand(
    "preflight <workspace>",
    "Check offline workspace paths, chat cutover and schedule restore risks without running Git",
    (workspace: string) => reportPreflight(view, workspace),
  );
  subcommand("list", "List each registered office key with its platform and conversation id", () =>
    reportOffices(view),
  );
  subcommand(
    "sessions [office-key]",
    "List session IDs and forks from temporary copies of registered databases",
    (key?: string) => reportSessions(view, key),
  );
  subcommand(
    "schedules [office-key]",
    "List periodic schedules with the definition hash an operator approves",
    (key?: string) => reportSchedules(view, key),
  );
  subcommand("storage", "Show host chat and session file sizes by office, largest first", () =>
    reportStorage(view),
  );
  subcommand("rebind-github", "Confirm a changed GitHub account ID", () =>
    rebindGithub(operator).catch((err) => {
      console.error(errorMessage(err));
      return 1;
    }),
  );
  return run(argv);
}

async function reportOffices(view: ReturnType<typeof operatorOffices>) {
  const offices = await view.list();
  console.log(`Offices (${offices.length}):`);
  for (const office of offices)
    console.log(`  ${office.key}  ${office.platform}  ${office.conversationId}`);
  return 0;
}

async function reportSessions(view: ReturnType<typeof operatorOffices>, key?: string) {
  const rows = await view.sessions(key);
  let count = 0,
    unavailable = 0;
  for (const { office, sessions } of rows) {
    if (!sessions) {
      unavailable++;
      console.log(`${office}  unavailable`);
      continue;
    }
    console.log(`${office}  ${sessions.length} sessions`);
    for (const session of sessions) {
      count++;
      console.log(
        "  " +
          JSON.stringify({
            key: session.key,
            id: session.id,
            created: new Date(session.createdAt).toISOString(),
            root: session.root,
            parent: session.parentSessionId,
            fork: session.forkEntryId,
          }),
      );
    }
  }
  console.log(`${rows.length} offices; ${count} sessions; ${unavailable} unavailable`);
  return unavailable ? 1 : 0;
}

async function reportPreflight(view: ReturnType<typeof operatorOffices>, workspace: string) {
  const issues = await view.preflight(workspace);
  for (const issue of issues) console.log(JSON.stringify(issue));
  console.log(
    `${issues.length} ${issues.length === 1 ? "finding" : "findings"}. Limited scan: office logs, memory, top-level skills, scratch checkouts and schedule restore risks. Review other scripts and scheduled paths separately.`,
  );
  if (issues.some(({ reason }) => reason === "personal-schedule-unmatched"))
    console.log(
      "Personal timers no longer match their files and will not fire as registered. Check for replacements and reconcile with their owners before recreating any.",
    );
  if (issues.some(({ reason }) => reason === "schedule-replay-risk"))
    console.log(
      "Pending office reminders may run twice. Reconcile their delivery and external effects before restarting.",
    );
  return issues.length ? 1 : 0;
}
async function reportSchedules(view: ReturnType<typeof operatorOffices>, key?: string) {
  for (const { office, schedules } of await view.schedules(key)) {
    console.log(`${office}  ${schedules.length} periodic schedules`);
    for (const schedule of schedules) console.log("  " + JSON.stringify(schedule));
  }
  return 0;
}
async function reportStorage(view: ReturnType<typeof operatorOffices>) {
  const rows = await view.storage();
  let total = 0n,
    unavailable = 0;
  console.log("CHAT_BYTES\tDB_BYTES\tSIDECAR_BYTES\tTOTAL_BYTES\tOFFICE");
  for (const { key, bytes } of rows) {
    if (!bytes) {
      unavailable++;
      console.log(`?\t?\t?\t?\t${key}`);
      continue;
    }
    total += BigInt(bytes.total);
    console.log(
      `${bytes.chat ?? "-"}\t${bytes.db ?? "-"}\t${bytes.sidecars}\t${bytes.total}\t${key}`,
    );
  }
  console.log(
    `${rows.length} registered offices; ${total} observed bytes; ${unavailable} unavailable. - = absent, ? = unavailable`,
  );
  return unavailable ? 1 : 0;
}

export async function runLocalOfficeCommand(
  stateDir: string,
  argv: string[],
  token: string | undefined,
) {
  const code = await runOfficeCommand(argv, operatorOffices(stateDir, pinOperatorInstallation), {
    token,
    open: () => {
      const files = pinRegistryFiles(stateDir);
      const operator = openGithubOperator(stateDir, pinOperatorInstallation, files.files);
      return {
        ...operator,
        close() {
          operator.close();
          files.close();
        },
      };
    },
  });
  await new Promise<void>((resolve, reject) => {
    process.stdout.write("", (error) => (error ? reject(error) : resolve()));
  });
  return code;
}
