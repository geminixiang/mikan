#!/usr/bin/env node
import "./observability/instrument.js";

import { openDirectoryNoLinks } from "./infrastructure/directory-descriptor.js";
import {
  pinEventRecordRoot,
  readOfficeSchedules,
  scheduleDirectory,
} from "./office/registered-file.js";

import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { scrubRunCredentials } from "./harness/execution-resolver.js";
import { createIdentity } from "./identity/index.js";
import type { Cause, EdgeFacts, VerifiedInteraction } from "./identity/types.js";
import { join } from "node:path";
import { publicOfficeSnapshots } from "./office/public-snapshots.js";
import { installSessionStorage, SessionStore } from "./sessions/session-store.js";
import { startTurnJournal } from "./runtime/turn-journal.js";
import type { MessagingBot, BindNoticeTarget } from "./runtime/types.js";
import { GithubMessagingBot } from "./adapters/github/bot.js";
import { githubIssueToolScopes } from "./adapters/github/issue-tools.js";
import { createGithubToolPack } from "./adapters/github/tool-pack.js";
import type { GithubPolicy, GithubWebhookDelivery } from "./adapters/github/types.js";
import { TelegramMessagingBot } from "./adapters/telegram/bot.js";
import { SlackMessagingBot as SlackMessagingBotClass } from "./adapters/slack/bot.js";
import {
  describeSlackAppSync,
  slackAppApi,
  slackBotApi,
  syncSlackApp,
} from "./adapters/slack/app-config.js";
import { slackToolPackFactory } from "./adapters/slack/tool-pack.js";
import type { ConnectNativeSource, NativeRecovery, NativeSource } from "./adapters/types.js";
import type { PlatformSlackOps, SlackMessagingBotOptions } from "./adapters/slack/types.js";
import { bindSlackReceiptJournal, slackReceiptPolicy } from "./adapters/slack/receipts.js";
import { SLACK_BLOCKKIT_TOOL } from "./adapters/slack/tools/blockkit.js";
import type { PlatformToolPackFactory } from "./harness/tools/types.js";
import { OfficeEventStore, personalScheduleFiles } from "./events/index.js";
import { createEventTool } from "./harness/tools/event.js";
import { EventScheduler } from "./events/scheduler.js";
import { BackgroundJobs } from "./events/jobs.js";
import * as log from "./log.js";
import { createProcessShutdownHandler, runShutdownSteps } from "./cli/process-lifecycle.js";
import { closeWebServer, startWebServer } from "./adapters/web/server.js";
import { openHostLinkTokens } from "./infrastructure/host-link-tokens.js";
import { InMemoryAdminTokenStore } from "./adapters/web/admin/portal.js";
import { InMemoryDesktopTokenStore } from "./adapters/web/desktop/index.js";
import { OfficeDesktop } from "./sandbox/desktop.js";
import { ActorExecutionResolver } from "./sandbox/workspace-launch.js";
import { bindInspectSession } from "./runtime/session-inspection.js";
import { InMemorySessionViewTokenStore } from "./adapters/web/session-view/portal.js";
import { DockerContainerManager } from "./sandbox/provisioner.js";
import {
  findUnusedSettings,
  loadGithubPolicy,
  loadGlobalSettings,
  MissingGlobalSettingsError,
} from "./settings/index.js";
import { assertStateDirOutsideWorkspace } from "./file-guards.js";
import { resolveLinkBaseUrl, resolveLinkListenHost } from "./env-manifest.js";
import { configureHttpDispatcher } from "./harness/http.js";
import { useJevModels } from "./harness/jev.js";
import { defaultModelsJsonPath, MikanModels } from "./harness/models.js";
import { RunEventHub } from "./harness/run-events.js";
import { loadMikanEnv, readEnv } from "./env-manifest.js";
import { ensureDirExists } from "./file-guards.js";
import { doctor } from "./cli/doctor.js";
import { packageVersion } from "./package-version.js";
import { SandboxError } from "./sandbox/utils.js";
import { validateSandbox } from "./sandbox/registry.js";
import { helpText, resolveBoot } from "./cli/boot.js";
import type { BootPlan } from "./cli/types.js";
import { runOnboardCommand } from "./cli/onboard.js";
import {
  assertStateMigrated,
  beginOnboarding,
  envReport,
  noPlatformsMessage,
  platformIsActive,
  retiredEnvWarnings,
} from "./env-manifest.js";
import { divertEnrollmentCommands, enrollmentCommandOf } from "./adapters/enrollment-commands.js";
import { bindOwnedFiles } from "./infrastructure/owned-files.js";
import { CHANNEL_KIND_FILE } from "./office/projection.js";
import { JOB_JOURNAL_FILENAME } from "./office/job-recovery.js";
import { PUBLISHED_ATTACHMENT_PREFIX, RECEIPT_STORE_DIRNAME } from "./office/receipt-files.js";
import { SETTINGS_FILENAME } from "./settings/index.js";
import { configuredGithubEgress } from "./sandbox/github-installation.js";
import {
  admittedOwnerWork,
  admittedWorkTools,
  verifiedComputerAdmission,
} from "./runtime/live-receipts.js";
import { enrollmentNoticeDelivery } from "./runtime/reply-outbox.js";
import { enrollmentRouting } from "./runtime/enrollment-routing.js";
import { interruptedTranscripts, personalToolInvocations } from "./sessions/session-store.js";
import { connectOwnerMcp } from "./harness/mcp.js";
import { mountPersonalVault } from "./vault/personal-kernel.js";
import { openInstallationSigningKey } from "./vault/signing-key.js";
import { pinOperatorInstallation } from "./env-manifest.js";
import { mutateOfficeSkill } from "./infrastructure/skill-tree.js";
import { withWorkspaceBrowser } from "./infrastructure/workspace-browser.js";
import { describeSkillDocuments } from "./harness/skills.js";
import { portalOfficeAccess } from "./office/portal-view.js";
import { operatorInstallation } from "./office/operator-view.js";
import { bindOperatorList, openGithubOperator } from "./office/operator-view.js";
import { runOfficeCommand } from "./cli/office.js";
import { runSlackCommand } from "./cli/slack.js";
import {
  createOfficeAddress,
  bindJobRecovery,
  OFFICE_LOG_FILENAME,
  officeStateRefPattern,
  officeStateSubRoot,
  SLACK_BLOCKKIT_DIRNAME,
  slackBlockKitSubRoot,
  REGISTRY_FILENAME,
  bindScheduleRecovery,
  createWorkspace,
  listRegisteredOffices,
  registeredSlackAddresses,
  officesNotOwnedBy,
  assertPlatformName,
} from "./office/index.js";
import type { PlatformName } from "./office/types.js";
import type { PublicConnection } from "./adapters/types.js";
import { createRunner } from "./harness/runner.js";
import { publicOfficeJobs } from "./runtime/public-job.js";
import { createRegistrationSource, noticeTransportRegistry } from "./runtime/registered-notice.js";
import type { ConnectNotices, ConversationRuntime } from "./runtime/types.js";

import { disclosePrivateReply } from "./harness/tools/secret-redaction.js";
import { createConversationRuntime, publicFileReceipt } from "./runtime/conversation-runtime.js";
import { captureError, shutdownObservability } from "./observability/index.js";
import { errorMessage } from "./unknown-values.js";

const WORLD_WRITABLE_MODE = 0o002;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5 * 60_000;
const SETTINGS_MAX_BYTES = 1024 * 1024;

const READABLE = { readableByOthers: true };
function pinRegistryFiles(stateDir: string) {
  return bindOwnedFiles(
    realpathSync(stateDir),
    [{ ref: REGISTRY_FILENAME, modes: ["read", "writeAtomic"], maxBytes: 16 * 1024 * 1024 }],
    READABLE,
  );
}
function pinGlobalSettings(stateDir: string) {
  return bindOwnedFiles(
    realpathSync(stateDir),
    [{ ref: SETTINGS_FILENAME, modes: ["read", "writeAtomic"], maxBytes: SETTINGS_MAX_BYTES }],
    READABLE,
  );
}
function pinOfficeStateFiles(stateDir: string) {
  return bindOwnedFiles(
    realpathSync(stateDir),
    [
      {
        ref: officeStateRefPattern(SETTINGS_FILENAME),
        modes: ["read", "writeAtomic"],
        maxBytes: SETTINGS_MAX_BYTES,
      },
      {
        ref: officeStateRefPattern(CHANNEL_KIND_FILE),
        modes: ["read", "writeAtomic"],
        maxBytes: 64,
      },
      {
        ref: officeStateRefPattern("events/work-*.json"),
        modes: ["create"],
        maxBytes: 1024 * 1024 * 1024,
      },
      {
        ref: officeStateRefPattern("events/*.json"),
        modes: ["create", "writeAtomic"],
        maxBytes: 1024 * 1024 * 1024,
      },
      {
        ref: officeStateRefPattern(JOB_JOURNAL_FILENAME),
        modes: ["writeAtomic"],
        maxBytes: 16 * 1024 * 1024,
      },
      {
        ref: officeStateRefPattern([RECEIPT_STORE_DIRNAME, "*", "*"].join("/")),
        modes: ["read", "writeAtomic"],
        maxBytes: 1024 * 1024 * 1024,
      },
    ],
    READABLE,
  );
}
function pinWorkspaceFiles(
  stateDir: string,
  workingDir: string,
  globalSettings: ReturnType<typeof pinGlobalSettings>,
) {
  const offices = pinOfficeStateFiles(stateDir);
  const chat = pinChatFiles(workingDir);
  const blockKit = bindOwnedFiles(
    realpathSync(stateDir),
    [
      {
        ref: [SLACK_BLOCKKIT_DIRNAME, "*", "*"].join("/"),
        modes: ["read", "writeAtomic"],
        maxBytes: 1,
      },
    ],
    READABLE,
  );
  const eventRoot = pinEventRecordRoot(openDirectoryNoLinks(stateDir));
  process.once("exit", eventRoot.close);
  return {
    eventRecords: eventRoot.bind,
    registry: pinRegistryFiles(stateDir).files,
    globalSettings: globalSettings.files,
    officeState: (key: string) => offices.narrow(officeStateSubRoot(key)),
    officeChat: (key: string) => chat.narrow(key),
    slackBlockKit: (key: string) => blockKit.narrow(slackBlockKitSubRoot(key)),
  };
}
function publicationStaging(workingDir: string) {
  const staging = join(realpathSync(workingDir), ".mikan-staging");
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  return staging;
}
function pinChatFiles(workingDir: string) {
  return bindOwnedFiles(
    realpathSync(workingDir),
    [
      { ref: `*/${OFFICE_LOG_FILENAME}`, modes: ["read", "append"], maxBytes: 1024 * 1024 * 1024 },
      {
        ref: ["*", `${PUBLISHED_ATTACHMENT_PREFIX}*`].join("/"),
        modes: ["create"],
        maxBytes: 1024 * 1024 * 1024,
      },
    ],
    { readableByOthers: true, staging: publicationStaging(workingDir) },
  );
}

function ensureSecureStateDir(path: string): void {
  let stat;
  try {
    stat = statSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      return;
    }
    console.error(`Error: cannot access state directory ${path}: ${(err as Error).message}`);
    process.exit(1);
  }

  if (!stat.isDirectory()) {
    console.error(`Error: state directory ${path} exists but is not a directory`);
    process.exit(1);
  }

  if (stat.mode & WORLD_WRITABLE_MODE) {
    console.error(
      `Error: state directory ${path} is world-writable (mode ${(stat.mode & 0o777).toString(8)}). ` +
        `Credentials stored there would be exposed to other local users. ` +
        `Fix with: chmod 0700 ${path}`,
    );
    process.exit(1);
  }

  const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
  if (euid !== undefined && stat.uid !== euid) {
    console.error(
      `Error: state directory ${path} is owned by uid ${stat.uid} but mikan is running as uid ${euid}. ` +
        `Run mikan as the directory owner.`,
    );
    process.exit(1);
  }
}

function handleStartupError(error: unknown): never {
  if (error instanceof SandboxError) {
    for (const line of error.formatForCli()) {
      console.error(line);
    }
    process.exit(1);
  }
  if (error instanceof MissingGlobalSettingsError) {
    console.error(`Missing global settings: ${error.settingsPath}`);
    console.error("");
    console.error("Run onboarding to create it:");
    console.error(`  mikan onboard`);
    console.error("");
    console.error("Then review the generated settings.json and start mikan again.");
    process.exit(1);
  }
  if (error instanceof Error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }
  console.error(String(error));
  process.exit(1);
}

function githubComputerLeaf(root: string) {
  if (!existsSync(root)) return;
  const owned = bindOwnedFiles(
    root,
    ["leaf.pem", "leaf-key.pem"].map((ref) => ({ ref, modes: ["read"], maxBytes: 65536 })),
  );
  try {
    return {
      cert: Buffer.from(owned.files.read("leaf.pem") ?? []),
      key: Buffer.from(owned.files.read("leaf-key.pem") ?? []),
    };
  } finally {
    owned.close();
  }
}

function signingKey(root: string): Uint8Array {
  const opened = openInstallationSigningKey(root);
  if (opened.quarantined) {
    log.logWarning(
      "The personal vault signing key was missing; earlier personal grants were quarantined and are no longer used",
      "each person must run /login again",
    );
  }
  return opened.key;
}

async function waitForGracefulDrain(drain: Promise<unknown>): Promise<boolean> {
  let timeout: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    drain.then(() => true),
    new Promise<false>((resolve) => {
      timeout = setTimeout(() => resolve(false), SHUTDOWN_DRAIN_TIMEOUT_MS);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  return settled;
}

interface MikanDependencies {
  createModels?: typeof MikanModels.create;
  slackTransport?: Pick<SlackMessagingBotOptions, "socket" | "webApi" | "fetch">;
}

export async function runMikan(
  argv: string[] = process.argv.slice(2),
  dependencies: MikanDependencies = {},
): Promise<void> {
  let plan: BootPlan;
  try {
    plan = resolveBoot(argv);
    if (plan.mode === "run" && plan.envFile) loadMikanEnv(plan.envFile);
  } catch (error) {
    handleStartupError(error);
  }

  const SLACK_APP_TOKEN = readEnv("SLACK_APP_TOKEN");
  const SLACK_BOT_TOKEN = readEnv("SLACK_BOT_TOKEN");
  const TELEGRAM_BOT_TOKEN = readEnv("TELEGRAM_BOT_TOKEN");
  const DISCORD_BOT_TOKEN = readEnv("DISCORD_BOT_TOKEN");
  const GITHUB_AGENT_TOKEN = readEnv("GITHUB_AGENT_TOKEN");
  const GITHUB_WEBHOOK_SECRET = readEnv("GITHUB_WEBHOOK_SECRET");
  const OPENCONNECTOR_ENDPOINT = readEnv("OPENCONNECTOR_ENDPOINT");
  const OPENCONNECTOR_ADMIN_TOKEN = readEnv("OPENCONNECTOR_ADMIN_TOKEN");
  const LINK_BASE_URL = resolveLinkBaseUrl();
  const LINK_PORT_RAW = readEnv("LINK_PORT");
  const LINK_PORT = LINK_PORT_RAW ? parseInt(LINK_PORT_RAW, 10) : LINK_BASE_URL ? 8181 : undefined;

  if (plan.mode === "doctor") {
    console.log(doctor(plan.stateDir));
    process.exit(0);
  }
  if (plan.mode === "slack") {
    process.exit(await runSlackCommand(plan.slackArgs ?? []));
  }

  if (plan.mode === "office") {
    try {
      const stateDir = plan.stateDir;
      process.exit(
        await runOfficeCommand(
          plan.officeArgs ?? [],
          () => {
            const root = operatorInstallation(stateDir, pinOperatorInstallation);
            try {
              return bindOperatorList(root.readRegistry)();
            } finally {
              root.close();
            }
          },
          {
            token: GITHUB_AGENT_TOKEN,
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
          },
        ),
      );
    } catch (error) {
      handleStartupError(error);
    }
  }

  const httpIdleTimeoutMs = configureHttpDispatcher();

  if (plan.mode === "help") {
    console.log(helpText());
    process.exit(0);
  }

  if (plan.mode === "env") {
    console.log(envReport());
    process.exit(0);
  }

  if (plan.mode === "version") {
    console.log(packageVersion());
    process.exit(0);
  }

  if (plan.mode === "onboard") {
    const stateDir = plan.stateDir;
    let code = 1;
    try {
      const onboarding = beginOnboarding(stateDir, plan.workingDir);
      try {
        ensureSecureStateDir(stateDir);
        const root = operatorInstallation(stateDir, pinOperatorInstallation);
        const state = pinGlobalSettings(stateDir);
        try {
          code = await runOnboardCommand({ stateDir, files: state.files }, root.inspectSettings);
        } finally {
          state.close();
          root.close();
        }
        if (code === 0) onboarding.recordFreshBaseline();
      } finally {
        onboarding.release();
      }
    } catch (err) {
      console.error(errorMessage(err));
      code = 1;
    }
    process.exit(code);
  }

  const sandbox = plan.sandbox;
  const stateDir = plan.stateDir;
  const workingDir = plan.workingDir;
  let stateFence: ReturnType<typeof assertStateMigrated> | undefined;
  try {
    stateFence = assertStateMigrated(stateDir, workingDir);
  } catch (error) {
    handleStartupError(error);
  }
  ensureSecureStateDir(stateDir);
  if (!plan.workingDirExplicit) {
    ensureDirExists(workingDir);
  }
  let globalSettingsFiles: ReturnType<typeof pinGlobalSettings>;
  try {
    assertStateDirOutsideWorkspace(stateDir, workingDir);
    globalSettingsFiles = pinGlobalSettings(stateDir);
  } catch (error) {
    handleStartupError(error);
  }
  const settingsStore = { stateDir, files: globalSettingsFiles.files };

  const hasSlack = platformIsActive("slack");
  const hasTelegram = platformIsActive("telegram");
  const hasDiscord = platformIsActive("discord");
  const hasGithub = platformIsActive("github");

  if (!hasSlack && !hasTelegram && !hasDiscord && !hasGithub) {
    console.error(noPlatformsMessage());
    process.exit(1);
  }

  let githubPolicy: GithubPolicy | undefined;
  try {
    githubPolicy = hasGithub ? loadGithubPolicy(settingsStore) : undefined;
    if (hasGithub && !LINK_PORT) {
      throw new Error("GitHub receives webhooks on the link server: set LINK_PORT and LINK_URL");
    }
  } catch (error) {
    handleStartupError(error);
  }

  try {
    await validateSandbox(sandbox);
  } catch (error) {
    handleStartupError(error);
  }

  const hostLinks = openHostLinkTokens(stateDir);
  process.once("exit", hostLinks.close);
  let workspace: ReturnType<typeof createWorkspace>;
  try {
    workspace = createWorkspace({
      root: workingDir,
      stateDir,
      files: {
        ...pinWorkspaceFiles(stateDir, workingDir, globalSettingsFiles),
        redactHistory: hostLinks.redact,
      },
    });
  } catch (error) {
    handleStartupError(error);
  }

  scrubRunCredentials(stateDir);

  const startupConfig = (() => {
    try {
      return loadGlobalSettings(settingsStore);
    } catch (error) {
      handleStartupError(error);
    }
  })();
  const registeredOffices = listRegisteredOffices(stateDir).map((record) =>
    workspace.office(createOfficeAddress(record.platform, record.conversationId)),
  );
  for (const warning of retiredEnvWarnings()) {
    log.logWarning(
      "Environment variable that mikan ignores; remove it from ~/.mikan/mikan.env",
      warning,
    );
  }
  const daemonUid = process.platform === "linux" ? process.getuid?.() : undefined;
  const foreignOffices =
    daemonUid === undefined ? [] : officesNotOwnedBy(registeredOffices, daemonUid);
  if (foreignOffices.length > 0) {
    log.logWarning(
      `${foreignOffices.length} conversation directories are not owned by uid ${daemonUid}; their sandboxes cannot write them and every tool call there fails. Fix: chown -R $(id -u):$(id -g) <directory>`,
      foreignOffices.slice(0, 5).join("\n"),
    );
  }
  for (const unused of findUnusedSettings(settingsStore, registeredOffices)) {
    log.logWarning(
      `Settings that mikan ignores; remove them from ${unused.path}`,
      unused.keys.join(", "),
    );
  }
  const sandboxSettings = startupConfig.sandbox;
  const sandboxLimits =
    sandboxSettings?.cpus || sandboxSettings?.memory
      ? { cpus: sandboxSettings?.cpus, memory: sandboxSettings?.memory }
      : undefined;

  function githubEgress() {
    if (!OPENCONNECTOR_ENDPOINT || !OPENCONNECTOR_ADMIN_TOKEN || !portalBaseUrl()) return;
    try {
      return configuredGithubEgress(
        githubComputerLeaf(join(stateDir, "github-egress")),
        (projection) => personalVault?.githubOwnerFor(projection),
      );
    } catch {
      log.logWarning(
        "GitHub sandbox access is unavailable. Check the certificate and key in github-egress.",
      );
      return undefined;
    }
  }
  const provisioner = new DockerContainerManager(sandbox.image, {
    limits: sandboxLimits,
    workspaceRoot: workspace.root,
    networkPool: readEnv("SANDBOX_NETWORK_POOL"),
    githubEgress: githubEgress(),
  });
  try {
    await provisioner.prepareImage();
    await provisioner.checkWorkspace(workspace.root);
  } catch (error) {
    handleStartupError(error);
  }

  ensureDirExists(workspace.skillsDir);
  try {
    writeFileSync(workspace.memoryPath, "", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }

  const sessionViewTokenStore = new InMemorySessionViewTokenStore(hostLinks.issue, (verify) =>
    bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
  );
  const desktopTokenStore = new InMemoryDesktopTokenStore(hostLinks.issue);
  const desktop = provisioner ? new OfficeDesktop(provisioner) : undefined;
  const sandboxLaunch = new ActorExecutionResolver(provisioner, (...args) =>
    journal.recordComputerReadiness(...args),
  );
  const openDesktop = desktop
    ? desktopTokenStore.bindLaunch(
        (target: Parameters<typeof sandboxLaunch.prepare>[0]) => sandboxLaunch.prepare(target),
        desktop,
      )
    : undefined;
  const runEvents = new RunEventHub();
  const adminTokenStore = new InMemoryAdminTokenStore(hostLinks.issue);
  const tokenStores = [sessionViewTokenStore, desktopTokenStore, adminTokenStore];
  setInterval(() => tokenStores.forEach((store) => store.purge()), 5 * 60 * 1000).unref();

  function portalBaseUrl(): string | undefined {
    if (LINK_BASE_URL) return LINK_BASE_URL;
    if (LINK_PORT) return `http://localhost:${LINK_PORT}`;
    return undefined;
  }
  const MANAGED_SANDBOX_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

  const botsByPlatform: Record<string, MessagingBot> = {};
  let installNotices: ConnectNotices | undefined;
  const connectNotices: ConnectNotices = (lookup) => (actual) => {
    if (!installNotices) return async () => "closed";
    return installNotices(lookup)(actual);
  };
  const backgroundJobs = new BackgroundJobs(bindJobRecovery(workspace), connectNotices);

  if (provisioner) {
    await provisioner.reconcile(workspace.root);
    backgroundJobs.restore();
    await provisioner.stopIdle(MANAGED_SANDBOX_IDLE_TIMEOUT_MS);
    setInterval(
      () => provisioner.stopIdle(MANAGED_SANDBOX_IDLE_TIMEOUT_MS),
      MANAGED_SANDBOX_IDLE_TIMEOUT_MS,
    ).unref();
  }

  function requireGithubBot(op: string): GithubMessagingBot {
    const bot = botsByPlatform.github as GithubMessagingBot | undefined;
    if (!bot) {
      throw new Error(`${op}: the GitHub platform is not running`);
    }
    return bot;
  }

  function requireSlackBot(op: string): SlackMessagingBotClass {
    const bot = botsByPlatform.slack as SlackMessagingBotClass | undefined;
    if (!bot) {
      throw new Error(`${op}: the Slack platform is not running`);
    }
    return bot;
  }

  const githubIssues = githubIssueToolScopes();
  function buildPlatformToolPackFactories(platform: PlatformName): PlatformToolPackFactory[] {
    const factories: PlatformToolPackFactory[] = [];
    if (hasSlack) {
      const platformSlackOps: PlatformSlackOps = {
        postBlocks: async (store, { text, blocks }) => {
          const bot = requireSlackBot(SLACK_BLOCKKIT_TOOL);
          const ts = await bot.postToolBlocks(store, text, blocks);
          return { ts };
        },
        updateBlocks: async (store, { ts, text, blocks }) => {
          const bot = requireSlackBot(SLACK_BLOCKKIT_TOOL);
          await bot.updateToolBlocks(store, ts, text, blocks);
        },
        resolveMentions: (text) => requireSlackBot(SLACK_BLOCKKIT_TOOL).resolveMentions(text),
      };
      const slack = slackToolPackFactory(platform, platformSlackOps);
      if (slack) factories.push(slack);
    }
    if (!githubPolicy) return factories;
    const githubCapabilities = githubPolicy.capabilities;
    factories.push((invocation) =>
      createGithubToolPack(githubCapabilities, () =>
        githubIssues.resolve(invocation()?.githubIssue),
      ),
    );
    return factories;
  }

  const mikanModels = (dependencies.createModels ?? MikanModels.create)({
    modelsJsonPath: defaultModelsJsonPath(stateDir),
  });
  useJevModels(mikanModels);

  const snapshots = publicOfficeSnapshots(workspace, installSessionStorage);
  const officeRecords = snapshots.officeRecords;
  const evidenceLookups: Array<(handle: VerifiedInteraction) => EdgeFacts | undefined> = [];
  function readNativeEvidence(handle: VerifiedInteraction) {
    for (const lookup of evidenceLookups) {
      const facts = lookup(handle);
      if (facts) return facts;
    }
    return undefined;
  }
  const recoverSchedules = bindScheduleRecovery(workspace, readOfficeSchedules);
  const replyPlanners = new Map<string, (text: string) => string[]>();
  const journal = startTurnJournal(
    join(stateDir, "run-journal.sqlite"),
    officeRecords,
    readNativeEvidence,
    SessionStore.settledAnswer,
    {
      disclosePrivateReply,
      planPrivateReply(platform, text, installation) {
        const planner = replyPlanners.get(JSON.stringify([platform, installation]));
        if (!planner) throw Error("No bound final presentation planner");
        return planner(text);
      },
      connectSchedules: personalScheduleFiles({
        recover: recoverSchedules,
        bind: snapshots.schedulePublications(scheduleDirectory),
      }),
      publicFileReceipt: (message) => publicFileReceipt(handler, message),
    },
  );
  const noticeTransports = noticeTransportRegistry(
    journal,
    officeRecords,
    snapshots.conflictsWithScheduledInstallation,
  );
  const identity = createIdentity({
    evidence: readNativeEvidence,
    hostRecords: journal.facts,
    clock: () => Date.now(),
  });

  const nativeSources: NativeSource[] = [];
  const noticeRoutes: NativeRecovery[] = [];
  const nativeSourceOf = (actual: VerifiedInteraction) =>
    nativeSources.find((source) => source.evidence(actual) !== undefined);
  const enrollment = enrollmentRouting<VerifiedInteraction, Cause>({
    delivery: (actual) => {
      const delivery = nativeSourceOf(actual)?.delivery(actual);
      const command = delivery && enrollmentCommandOf(delivery.text);
      if (!delivery || command === undefined) return undefined;
      return { ...command, thread: delivery.thread, reply: delivery.reply };
    },
    evidence: (actual) => nativeSourceOf(actual)?.evidence(actual),
    attestDM: identity.attestDM,
    bindAdmission: identity.bindAdmission,
    causeOwner: identity.causeOwner,
    causeOffice: identity.causeOffice,
  });
  const localWorkTools = admittedWorkTools(
    journal,
    personalToolInvocations(),
    provisioner.projectedJobs.bind(provisioner),
  );
  let personalVault: Awaited<ReturnType<typeof mountPersonalVault>> | undefined;
  let personalVaultFiles: ReturnType<typeof bindOwnedFiles> | undefined;
  let personalVaultPoll: NodeJS.Timeout | undefined;
  const PERSONAL_VAULT_POLL_MS = 5_000;

  async function startPersonalVault(): Promise<void> {
    if (!OPENCONNECTOR_ENDPOINT && !OPENCONNECTOR_ADMIN_TOKEN) return;
    const pageOrigin = portalBaseUrl();
    if (!OPENCONNECTOR_ENDPOINT || !OPENCONNECTOR_ADMIN_TOKEN || !pageOrigin) {
      enrollment.unavailable();
      log.logWarning(
        "Personal accounts are unavailable. Set OPENCONNECTOR_ENDPOINT, OPENCONNECTOR_ADMIN_TOKEN and LINK_URL, or unset both OpenConnector variables.",
      );
      return;
    }
    try {
      const endpoint = new URL(OPENCONNECTOR_ENDPOINT).href;
      const root = join(realpathSync(stateDir), "personal-vault");
      mkdirSync(root, { recursive: true, mode: 0o700 });
      personalVaultFiles = bindOwnedFiles(root, [
        {
          ref: "public-mint-intents.json",
          modes: ["read", "writeAtomic"],
          maxBytes: 4194304,
        },
        {
          ref: "open-connector-mint-intents.json",
          modes: ["read", "writeAtomic"],
          maxBytes: 4194304,
        },
      ]);
      personalVault = await mountPersonalVault({
        issuerIdentity: endpoint,
        computerAdmission: (projection) => verifiedComputerAdmission(journal, projection),
        issueLinkToken: hostLinks.issue,
        endpoint,
        adminToken: OPENCONNECTOR_ADMIN_TOKEN,
        stateDir: root,
        journalFiles: personalVaultFiles.files,
        publicJournalFiles: personalVaultFiles.files,
        signingKey: signingKey(root),
        pageOrigin,
        clock: () => Date.now(),
        ownerAdmission: (work) => admittedOwnerWork(journal, work),
        connectNotices: enrollmentNoticeDelivery(noticeRoutes),
        installReceipt: enrollment.installReceipt,
        readReceipt: enrollment.readReceipt,
      });
      personalVaultPoll = setInterval(() => {
        void personalVault
          ?.poll()
          .catch((error) =>
            log.logWarning("Personal account enrollment poll failed", errorMessage(error)),
          );
      }, PERSONAL_VAULT_POLL_MS);
      personalVaultPoll.unref();
    } catch (error) {
      const warning = enrollment.unavailable(error);
      personalVaultFiles?.close();
      personalVaultFiles = undefined;
      log.logWarning(warning);
    }
  }

  async function closePersonalVault(): Promise<void> {
    if (personalVaultPoll) clearInterval(personalVaultPoll);
    enrollment.unavailable();
    if (personalVault) await personalVault.close();
    personalVault = undefined;
    personalVaultFiles?.close();
    personalVaultFiles = undefined;
  }

  let eventScheduler: EventScheduler | undefined;
  let slackStartupReady: (() => Promise<void>) | undefined;
  let slackStartupInspect: Parameters<BindNoticeTarget>[0] | undefined;
  let slackStartupTarget: ReturnType<BindNoticeTarget> | undefined;
  process.once("exit", () => journal.close());
  let connectPublic!: PublicConnection;
  let connectViewer!: PublicConnection;
  const registeredTicks = new Set<NodeJS.Timeout>();
  let connectLive!: ConnectNativeSource;
  const handler: ConversationRuntime = createConversationRuntime<VerifiedInteraction, Cause>(
    {
      models: { find: (provider, id) => mikanModels.find(provider, id) },
      githubCapabilities: githubPolicy?.capabilities,
      bindGithubIssue: githubPolicy
        ? (issue, current) =>
            githubIssues.bind(requireGithubBot("GitHub issue tools").ops, issue, current)
        : undefined,
      startupTranscripts: registeredSlackAddresses(
        workspace,
        interruptedTranscripts,
        officeRecords,
      ),
      slackStartup: hasSlack
        ? {
            bind: (inspect) => {
              slackStartupInspect = inspect;
              return (actual) => slackStartupTarget?.(actual);
            },
            install: (ready) => {
              slackStartupReady = ready;
            },
            admit: journal.admitNotice,
          }
        : undefined,
      notices: {
        connect: noticeTransports.connect,
        install: (connect) => {
          installNotices = connect;
        },
      },
      attachBytes: journal.attachBytes,
      retireEngine: journal.retireEngine,
      publicJobs: publicOfficeJobs({
        engine: personalToolInvocations(),
        open: provisioner.projectedJobs.bind(provisioner),
        read: SessionStore.engineRegistration,
        register: journal.registerPublicJob,
        finish: journal.finishPublicJob,
        delivery: createRegistrationSource(connectNotices),
      }),
      personalTools: localWorkTools,
      openOwnerMcp: async (run) => {
        const lease = await personalVault?.openOwnerMcp(run);
        return lease && connectOwnerMcp(lease);
      },
      runnerFactory: ({ address, ...input }) =>
        createRunner({
          ...input,
          office: workspace.office(address),
          models: mikanModels,
          eventTool: createEventTool(
            new OfficeEventStore(
              workspace.office(address).eventFiles(),
              eventScheduler,
              journal.pendingSchedule,
            ),
          ),
          execution: sandboxLaunch.session(address, provisioner),
          platformToolPackFactories: buildPlatformToolPackFactories(address.platform),
        }),
      sessionViewTokenStore,
      openDesktop,
      adminTokenStore,
      registerSlackSubmission: journal.registerSlackSubmission,
      withRunPublisher: runEvents.withPublisher.bind(runEvents),
      portalBaseUrl: portalBaseUrl(),
    },
    (install) => {
      connectLive = (native) => {
        const source = { ...native, evidence: snapshots.nativeIngress(native.evidence) };
        evidenceLookups.push(source.evidence);
        nativeSources.push(source);
        if (source.recovery) {
          noticeRoutes.push(source.recovery);
          const { platform, installation, planFinalParts } = source.recovery;
          if (planFinalParts)
            replyPlanners.set(JSON.stringify([platform, installation]), planFinalParts);
        }
        return install({
          source: divertEnrollmentCommands(source, enrollment.route),
          journal,
          attestDM: identity.attestDM,
          bindAdmission: identity.bindAdmission,
          causeOwner: identity.causeOwner,
          persistenceFor: identity.persistenceFor,
          recoveryFor: identity.recoveryFor,
          installRegisteredTick(tick) {
            registeredTicks.add(setInterval(tick, 1000).unref());
          },
          queue: (commit) => {
            void commit().catch(() => log.logWarning("Live receipt run failed"));
          },
        });
      };
    },
    (install) => {
      connectViewer = (source) => install(source.lookup, journal.claimPublic, officeRecords);
      connectPublic = (source) =>
        install(
          snapshots.nativeIngress(source.lookup),
          journal.claimPublic,
          officeRecords,
          journal.publicFailure,
        );
    },
  );

  log.logStartup(workingDir, `oci:${sandbox.image}`);
  logHarnessStartupSummary();

  function logHarnessStartupSummary(): void {
    const access = [
      hasSlack && "Slack: workspace DMs, mentions and enabled auto-replies",
      hasTelegram && "Telegram: anyone who can DM the bot or mention it in a group",
      hasDiscord && "Discord: DMs, mentions, replies and visible threads",
      githubPolicy &&
        `GitHub: configured repositories and triggers (${githubPolicy.minPermission}+${githubPolicy.users ? ", listed users only" : ""})`,
    ].filter(Boolean);
    log.logInfo(
      `Model costs: the configured model account pays. Who can trigger work: ${access.join("; ")}.`,
    );
    const proxy =
      process.env.HTTPS_PROXY ??
      process.env.https_proxy ??
      process.env.HTTP_PROXY ??
      process.env.http_proxy;
    log.logInfo(
      `HTTP dispatcher: idle timeout ${httpIdleTimeoutMs}ms${proxy ? `, proxy ${proxy}` : ", no proxy"}`,
    );

    const modelsPath = defaultModelsJsonPath(stateDir);
    log.logInfo(
      existsSync(modelsPath)
        ? `Harness models.json: ${modelsPath}`
        : `Harness models.json: none (${modelsPath}) — built-in providers only`,
    );
  }

  if (hasSlack) {
    const slackMessagingBotToken = SLACK_BOT_TOKEN;
    const slackAppToken = SLACK_APP_TOKEN;
    if (!slackMessagingBotToken || !slackAppToken) {
      throw new Error("Slack startup requires both SLACK_APP_TOKEN and SLACK_BOT_TOKEN");
    }
    const receiptFiles = bindOwnedFiles(realpathSync(stateDir), slackReceiptPolicy, {
      readableByOthers: true,
    });
    process.once("exit", () => receiptFiles.close());
    const slackMessagingBot = new SlackMessagingBotClass(handler, {
      claimPersonalSlash: (installation: string, occurrence: string) =>
        journal.claimPublic(JSON.stringify(["slack-personal-command", installation, occurrence])),
      receiptJournal: bindSlackReceiptJournal(receiptFiles.files),
      installNoticeTarget: (bind) => {
        noticeTransports.install("slack", bind);
        if (slackStartupInspect) slackStartupTarget = bind(slackStartupInspect);
      },
      connectPublic,
      installPublicVisibility: snapshots.installSlack,
      installIntake: (lookup) =>
        snapshots.installSlackIntake(
          lookup,
          journal.slackReceiptReads({
            active: handler.isRunning.bind(handler),
            historyExists: SessionStore.historyExists,
            receiptSubmission: SessionStore.receiptSubmission,
          }),
        ),
      installReplyHistory: snapshots.installSlackReply,
      installHistory: snapshots.installHistory,
      installJoinedHistory: snapshots.installJoinedHistory,
      appToken: slackAppToken,
      botToken: slackMessagingBotToken,
      socket: dependencies.slackTransport?.socket,
      webApi: dependencies.slackTransport?.webApi,
      fetch: dependencies.slackTransport?.fetch,
      connectLive,
    });
    botsByPlatform.slack = slackMessagingBot;
    log.logInfo("Platform: Slack");
    const appSync = await syncSlackApp({
      stateDir,
      apps: slackAppApi(dependencies.slackTransport?.fetch),
      bot: slackBotApi(slackMessagingBotToken, dependencies.slackTransport?.fetch),
    });
    const appSyncLine = describeSlackAppSync(appSync);
    if (appSyncLine) {
      if (appSync.status === "failed") log.logWarning(appSyncLine);
      else log.logInfo(appSyncLine);
    }
  }
  if (hasTelegram) {
    const telegramToken = TELEGRAM_BOT_TOKEN;
    if (!telegramToken) {
      throw new Error("Telegram startup requires TELEGRAM_BOT_TOKEN");
    }
    const telegramMessagingBot = new TelegramMessagingBot(handler, {
      installIntake: snapshots.installTelegramIntake,
      installNoticeTarget: (bind) => {
        noticeTransports.install("telegram", bind);
      },
      connectPublic,
      token: telegramToken,
      connectLive,
      onPollingFailure: () => {
        log.logWarning("Telegram stopped delivering messages; exiting so the process restarts");
        process.exit(1);
      },
    });
    botsByPlatform.telegram = telegramMessagingBot;
    log.logInfo("Platform: Telegram");
  }
  if (hasDiscord) {
    const discordToken = DISCORD_BOT_TOKEN;
    if (!discordToken) {
      throw new Error("Discord startup requires DISCORD_BOT_TOKEN");
    }
    const { DiscordMessagingBot } = await import("./adapters/discord/bot.js");
    const discordMessagingBot = new DiscordMessagingBot(handler, {
      claimInteraction: (id) => journal.claimPublic(JSON.stringify(["discord-interaction", id])),
      installIntake: snapshots.installDiscordIntake,
      installNoticeTarget: (bind) => {
        noticeTransports.install("discord", bind);
      },
      connectPublic,
      token: discordToken,
      installOffice: snapshots.installDiscordOffice,
      connectLive,
    });
    botsByPlatform.discord = discordMessagingBot;
    log.logInfo("Platform: Discord");
  }
  let receiveGithub: ((delivery: GithubWebhookDelivery) => Promise<void>) | undefined;
  if (githubPolicy && GITHUB_AGENT_TOKEN) {
    botsByPlatform.github = new GithubMessagingBot(handler, {
      connectParticipation: snapshots.githubParticipation,
      installNoticeTarget: (bind) => {
        noticeTransports.install("github", bind);
      },
      connectPublic,
      token: GITHUB_AGENT_TOKEN,
      installIntake: snapshots.installGithubIntake,
      installWebhook: (receive) => {
        receiveGithub = receive;
      },
      policy: githubPolicy,
    });
    log.logInfo("Platform: GitHub");
  }

  const webServer = LINK_PORT
    ? startWebServer({
        port: LINK_PORT,
        host: resolveLinkListenHost(),
        enrollmentPage: (request) =>
          personalVault
            ? personalVault.handlePage(request)
            : Promise.resolve(new Response(null, { status: 404 })),
        sessionViewTokenStore,
        sessionViewInteractive: {
          connectPublic: connectViewer,
          handler,
          botsByPlatform,
          runEvents: { subscribe: runEvents.subscribe.bind(runEvents) },
        },
        desktop: desktop ? { tokenStore: desktopTokenStore, desktop } : undefined,
        adminOptions: {
          ...portalOfficeAccess(
            workspace,
            (bearer) => adminTokenStore.peek(bearer),
            mutateOfficeSkill,
            withWorkspaceBrowser,
            {
              sessionLink: async (office, principal) => {
                const sessionKey = office.address.conversationId;
                if (!(await SessionStore.exists(office, sessionKey))) return undefined;
                return sessionViewTokenStore.create({
                  office,
                  sessionKey,
                  platform: office.address.platform,
                  conversationId: sessionKey,
                  platformUserId: principal.platformUserId,
                  platformUserName: principal.platformUserName,
                }).token;
              },
              schedules: {
                list: (office) =>
                  new OfficeEventStore(
                    office.eventFiles(),
                    undefined,
                    journal.pendingSchedule,
                  ).listSummaries(),
                delete: (office, name) =>
                  new OfficeEventStore(office.eventFiles(), eventScheduler).delete(name),
              },
              registeredModel: (provider, model) => !!mikanModels.find(provider, model),
              runtime: handler,
            },
          ),
          adminTokenStore,
          describeSkills: describeSkillDocuments,
          botsByPlatform,
        },
        githubWebhook:
          GITHUB_WEBHOOK_SECRET && receiveGithub
            ? {
                secret: GITHUB_WEBHOOK_SECRET,
                onDelivery: receiveGithub,
              }
            : undefined,
      })
    : undefined;

  const WEB_SERVER_CLOSE_GRACE_MS = 5000;

  function stopWebServer(): Promise<void> {
    if (!webServer) return Promise.resolve();
    return closeWebServer(webServer, WEB_SERVER_CLOSE_GRACE_MS);
  }

  async function stopConversationIntake(): Promise<void> {
    const results = await Promise.allSettled([
      ...Object.values(botsByPlatform).map((bot) => bot.stop()),
      stopWebServer(),
    ]);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0)
      throw new AggregateError(failures, "Failed to stop conversation intake");
  }

  async function drainConversationWork(intakeStop: Promise<void>): Promise<void> {
    const gracefulDrain = Promise.allSettled([intakeStop]);
    if (!(await waitForGracefulDrain(gracefulDrain))) {
      const runtimeResult = await Promise.allSettled([handler.shutdown(0)]);
      const failures: unknown[] = [
        new Error(`Conversation work did not drain within ${SHUTDOWN_DRAIN_TIMEOUT_MS}ms`),
        ...runtimeResult.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      ];
      throw new AggregateError(failures, "Failed to drain conversation work");
    }

    const results = [
      ...(await gracefulDrain),
      ...(await Promise.allSettled([handler.shutdown(SHUTDOWN_DRAIN_TIMEOUT_MS)])),
    ];
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length > 0)
      throw new AggregateError(failures, "Failed to drain conversation work");
  }

  eventScheduler = new EventScheduler(recoverSchedules, connectNotices);
  const slackMessagingBot = botsByPlatform.slack as SlackMessagingBotClass | undefined;
  if (slackMessagingBot) {
    slackMessagingBot.setEventScheduler(eventScheduler);
  }
  try {
    stateFence?.assertUnchanged();
  } catch (error) {
    handleStartupError(error);
  }
  eventScheduler.start();

  const shutdown = createProcessShutdownHandler({
    stop: () => {
      const intakeStop = stopConversationIntake();
      return runShutdownSteps([
        {
          name: "event scheduler",
          run: async () => {
            for (const timer of registeredTicks) clearInterval(timer);
            registeredTicks.clear();
            eventScheduler?.stop();
            backgroundJobs.stop();
          },
        },
        { name: "conversation work", run: () => drainConversationWork(intakeStop) },
        { name: "personal vault", run: () => closePersonalVault() },
      ]);
    },
    shutdownObservability: () => shutdownObservability(5000),
    captureError,
    warn: log.logWarning,
    exit: (code) => process.exit(code),
  });

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await startPersonalVault();
  await Promise.all(
    Object.entries(botsByPlatform).map(([platform, bot]) =>
      bot
        .start()
        .then(() => (platform === "slack" ? slackStartupReady?.() : undefined))
        .then(() => noticeTransports.ready(assertPlatformName(platform), connectNotices))
        .catch((err) => {
          log.logWarning("Failed to start bot", errorMessage(err));
          process.exit(1);
        }),
    ),
  );
  backgroundJobs.start();
}

if (import.meta.main) await runMikan();
