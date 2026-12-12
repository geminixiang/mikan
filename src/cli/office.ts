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
    login: string,
  ): { old: string; offices: readonly string[]; apply(): boolean } | undefined;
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
  const liveLogin = async () => {
    check();
    const { token } = operator;
    if (!token) throw new Error("Missing GitHub transport token");
    return (await new GithubClient({ token }).getAuthenticatedUser()).login;
  };
  const login = await liveLogin();
  check();
  const proposal = operator.prepare(stateDir, login);
  if (!proposal) {
    console.log("No GitHub offices need rebinding.");
    return 0;
  }
  if (
    (await confirm({
      message: `Rebind GitHub offices from ${proposal.old} to ${login}?\n${proposal.offices.join("\n")}`,
      initialValue: false,
    })) !== true
  )
    return 1;
  if ((await liveLogin()) !== login) throw new Error("GitHub login changed during confirmation");
  check();
  if (!proposal.apply()) throw new Error("GitHub office bindings changed during confirmation");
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
    .description("Confirm a changed GitHub installation login")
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
