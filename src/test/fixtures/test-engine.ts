import { execFile } from "node:child_process";
import { randomInt } from "node:crypto";
import { promisify } from "node:util";
const run = promisify(execFile);
export async function runTestEngine(file: string, args: string[]) {
  try {
    return await run(file, args);
  } catch (error) {
    if (
      args[0] !== "network" ||
      args[1] !== "create" ||
      !(error instanceof Error) ||
      !error.message.includes("all predefined address pools have been fully subnetted")
    )
      throw error;
    const subnet = `198.19.${randomInt(256)}.${16 * randomInt(16)}/28`;
    return run(file, [...args.slice(0, -1), "--subnet", subnet, args.at(-1)!]);
  }
}
