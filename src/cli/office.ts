import type { operatorOffices } from "../office/operator-view.js";
import { confirm } from "@clack/prompts";
import { errorMessage } from "../unknown-values.js";
import { GithubClient } from "../adapters/github/client.js";
import { cliCommand, commandExitCode } from "./arg-grammar.js";
interface GithubOperator {
  token: string | undefined;
  open(): {
    check(): void;
    close(): void;
    prepare(account: { id: number; login: string }):
      | {
          old: string;
          offices: readonly string[];
          apply(account: { id: number; login: string }): boolean;
        }
      | undefined;
  };
}
async function rebindGithub(operator: GithubOperator) {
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
  const command = cliCommand("mikan office").description("Inspect conversation offices");
  let result = 1;
  command
    .command("preflight <workspace>")
    .description(
      "Check an offline 1.8 workspace for guest path and chat cutover risks without running Git",
    )
    .action(async (workspace: string) => {
      result = await reportPreflight(view, workspace);
    });
  command
    .command("list")
    .description("List each registered office key with its platform and conversation id")
    .action(async () => {
      const offices = await view.list();
      console.log(`Offices (${offices.length}):`);
      for (const office of offices)
        console.log(`  ${office.key}  ${office.platform}  ${office.conversationId}`);
      result = 0;
    });
  command
    .command("sessions [office-key]")
    .description("List session IDs and forks from temporary copies of registered databases")
    .action(async (key?: string) => {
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
      result = unavailable ? 1 : 0;
    });
  command
    .command("schedules [office-key]")
    .description("List periodic schedules with the definition hash an operator approves")
    .action(async (key?: string) => {
      result = await reportSchedules(view, key);
    });
  command
    .command("storage")
    .description("Show host chat and session file sizes by office, largest first")
    .action(async () => {
      result = await reportStorage(view);
    });
  command
    .command("rebind-github")
    .description("Confirm a changed GitHub account ID")
    .action(async () => {
      try {
        if (!operator) throw new Error("Missing bound GitHub operator");
        result = await rebindGithub(operator);
      } catch (err) {
        console.error(errorMessage(err));
        result = 1;
      }
    });
  try {
    await command.parseAsync(argv, { from: "user" });
    return result;
  } catch (error) {
    return commandExitCode(error, command);
  }
}

async function reportPreflight(view: ReturnType<typeof operatorOffices>, workspace: string) {
  const issues = await view.preflight(workspace);
  for (const issue of issues) console.log(JSON.stringify(issue));
  console.log(
    `${issues.length} findings. Limited scan: office logs, memory, top-level skills and scratch checkouts. Review other scripts and scheduled paths separately.`,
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
