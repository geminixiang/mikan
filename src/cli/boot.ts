import { join, resolve } from "node:path";
import { envSummaryLines } from "../env-manifest.js";
import { parseSandboxArg, PUBLISHED_SANDBOX_SPEC } from "../sandbox/registry.js";
import type { BootPlan } from "./types.js";
import { cliCommand, nonEmptyValue, stateDirPath } from "./arg-grammar.js";

const SUBCOMMANDS = ["doctor", "office", "env", "slack"] as const;

interface BootOptions {
  envFile?: string;
  sandbox?: string;
  help?: boolean;
  version?: boolean;
  onboard?: boolean;
}

function bootCommand() {
  return cliCommand("mikan")
    .description("Multi-platform chat agent daemon")
    .helpOption(false)
    .argument("[working-directory...]", "Workspace directory (default: ~/.mikan/workspace)")
    .option("--sandbox <spec>", "oci | oci:<image[:tag]> (default: oci)", nonEmptyValue)
    .option(
      "--env-file <path>",
      "Load saved credentials at startup (existing environment wins)",
      nonEmptyValue,
    )
    .option("--onboard", "Interactive first-run setup (also: mikan onboard)")
    .option("-v, --version", "Print version")
    .option("-V", "Print version")
    .option("-h, --help", "Show help");
}

export function resolveBoot(args: string[] = process.argv.slice(2)): BootPlan {
  if (args[0] === "migrate") retiredMigration();
  const routed = subcommandPlan(args);
  if (routed) return routed;

  const command = bootCommand();
  command.parse(args, { from: "user" });
  const options = command.opts<BootOptions & { V?: boolean }>();
  const onboardFirst = args[0] === "onboard";
  const workingDirArg = (onboardFirst ? command.args.slice(1) : command.args).at(-1);
  if (!onboardFirst && command.args[0] === "migrate") retiredMigration();
  const sandboxArg = options.sandbox;
  const stateDir = stateDirPath();
  return {
    mode: bootMode({ ...options, version: options.version || options.V }, onboardFirst),
    stateDir,
    envFile: options.envFile,
    workingDir: workingDirArg ? resolve(workingDirArg) : join(stateDir, "workspace"),
    workingDirExplicit: workingDirArg !== undefined,
    sandbox: parseSandboxArg(sandboxArg ?? PUBLISHED_SANDBOX_SPEC),
  };
}

function retiredMigration(): never {
  throw Error(
    "mikan migrate was removed in 2.0. Finish migrations with the 1.8.x binary before upgrading. To open a directory named migrate, use ./migrate.",
  );
}

function subcommandPlan(args: string[]): BootPlan | undefined {
  const mode = SUBCOMMANDS.find((name) => name === args[0]);
  if (!mode) return undefined;
  const stateDir = stateDirPath();
  return {
    mode,
    officeArgs: mode === "office" ? args.slice(1) : undefined,
    slackArgs: mode === "slack" ? args.slice(1) : undefined,
    stateDir,
    workingDir: join(stateDir, "workspace"),
    workingDirExplicit: false,
    sandbox: parseSandboxArg(PUBLISHED_SANDBOX_SPEC),
  };
}

function bootMode(options: BootOptions, onboardFirst: boolean): BootPlan["mode"] {
  if (options.help) return "help";
  if (options.version) return "version";
  if (onboardFirst || options.onboard) return "onboard";
  return "run";
}

export function helpText(): string {
  return (
    bootCommand().helpInformation() +
    `
Commands:
  mikan doctor               Show blocked offices from the local run journal.
  mikan office sessions [office-key]   List sessions and fork lineage from temporary copies.
  mikan office preflight <workspace>  Check offline 1.8 guest paths before upgrading.
  mikan office storage       Show host chat and session file sizes, largest first.
  mikan office schedules [office-key]  List periodic schedules with their definition sha256.
  mikan office list          List office keys with their platform and conversation id.
  mikan env                  Show environment-variable inventory.
  mikan slack token          Store a Slack configuration token; mikan then keeps the Slack app configured.
  mikan slack set --name …   Customize the Slack app's name and description.
  mikan onboard              Interactive first-run setup.

Environment (platform tokens select which chat adapters start):
${envSummaryLines().join("\n")}
Run mikan env for the full inventory.`
  );
}
