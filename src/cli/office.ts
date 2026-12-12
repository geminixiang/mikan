type ListOperatorOffices = () => readonly {
  platform: string;
  conversationId: string;
  key: string;
}[];
import { cliCommand, commandExitCode } from "./arg-grammar.js";

export function runOfficeCommand(argv: string[], list: ListOperatorOffices): number {
  const command = cliCommand("mikan office").description("Inspect conversation offices");
  let result = 1;
  command
    .command("list")
    .description("List each registered office key with its platform and conversation id")
    .action(() => {
      const offices = list();
      console.log(`Offices (${offices.length}):`);
      for (const office of offices)
        console.log(`  ${office.key}  ${office.platform}  ${office.conversationId}`);
      result = 0;
    });
  try {
    command.parse(argv, { from: "user" });
    return result;
  } catch (error) {
    return commandExitCode(error, command);
  }
}
