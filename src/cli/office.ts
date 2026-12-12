import { lstatSync } from "node:fs";
import { confirm } from "@clack/prompts";
import { errorMessage } from "../unknown-values.js";
import { GithubClient } from "../adapters/github/client.js";
import { officeKey, OfficeRegistry } from "../office/index.js";
import { cliCommand, commandExitCode, stateDirPath } from "./arg-grammar.js";

interface GithubOperator {
  token: string | undefined;
  prepare(
    stateDir: string,
    account: { id: number; login: string },
  ):
    | {
        old: string;
        offices: readonly string[];
        apply(account: { id: number; login: string }): boolean;
      }
    | undefined;
}
async function rebindGithub(stateDir: string, operator: GithubOperator) {
  const root = lstatSync(stateDir);
  const check = () => {
    const st = lstatSync(stateDir);
    if (
      !st.isDirectory() ||
      st.uid !== process.getuid?.() ||
      st.mode & 0o022 ||
      st.dev !== root.dev ||
      st.ino !== root.ino
    )
      throw new Error("Not the owner of the pinned installation root");
  };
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
  const proposal = operator.prepare(stateDir, account);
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
  if (verified.id !== account.id) throw new Error("GitHub account ID changed during confirmation");
  check();
  if (!proposal.apply(verified))
    throw new Error("GitHub office bindings changed during confirmation");
  return 0;
}
export async function runOfficeCommand(argv: string[], operator: GithubOperator): Promise<number> {
  const command = cliCommand("mikan office").description("Inspect conversation offices");
  let result = 1;
  command
    .command("list")
    .description("List each registered office key with its platform and conversation id")
    .action(() => {
      result = listOffices(stateDirPath());
    });
  command
    .command("rebind-github")
    .description("Confirm a changed GitHub account ID")
    .action(async () => {
      try {
        result = await rebindGithub(stateDirPath(), operator);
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

function listOffices(stateDir: string): number {
  const offices = new OfficeRegistry(stateDir).getOffices();
  console.log(`Offices (${offices.length}):`);
  for (const office of offices) {
    console.log(`  ${officeKey(office)}  ${office.platform}  ${office.conversationId}`);
  }
  return 0;
}
