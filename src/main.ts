#!/usr/bin/env node
import "./observability/instrument.js";

import { readOfficeSchedules, scheduleDirectory } from "./office/registered-file.js";

import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { scrubRunCredentials } from "./harness/execution-resolver.js";
import { NativeIngress } from "./runtime/native-ingress.js";
import { join } from "node:path";
import { officeInstallations } from "./office/installations.js";
import { installSessionStorage, SessionStore } from "./sessions/session-store.js";
import { startTurnJournal } from "./runtime/turn-journal.js";
import type { MessagingBot, ConversationRuntime } from "./runtime/types.js";
import { GithubMessagingBot } from "./adapters/github/bot.js";
import { githubIssueToolScopes } from "./adapters/github/issue-tools.js";
import { createGithubToolPack } from "./adapters/github/tool-pack.js";
import type { GithubWebhookDelivery } from "./adapters/github/types.js";
import { TelegramMessagingBot } from "./adapters/telegram/bot.js";
import { SlackMessagingBot as SlackMessagingBotClass } from "./adapters/slack/bot.js";
import {
  describeSlackAppSync,
  slackAppApi,
  slackBotApi,
  syncSlackApp,
} from "./adapters/slack/app-config.js";
import { slackToolPackFactory } from "./adapters/slack/tool-pack.js";
import type { PlatformSlackOps } from "./adapters/slack/types.js";
import { bindSlackReceiptJournal, slackReceiptPolicy } from "./adapters/slack/receipts.js";
import { SLACK_BLOCKKIT_TOOL } from "./adapters/slack/tools/blockkit.js";
import type { PlatformToolPackFactory } from "./harness/tools/types.js";
import { OfficeEventStore, personalScheduleFiles } from "./events/index.js";
import { createEventTool } from "./harness/tools/event.js";
import { EventScheduler, periodicRunDefinition } from "./events/scheduler.js";
import { BackgroundJobs } from "./events/jobs.js";
import * as log from "./log.js";
import {
  createProcessShutdownHandler,
  drainConversationWork,
  runShutdownSteps,
} from "./cli/process-lifecycle.js";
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
  slackGitHubBinding,
  slackMetabaseBinding,
  loadGlobalSettings,
  MissingGlobalSettingsError,
  pinGlobalSettings,
} from "./settings/index.js";
import { assertStateDirOutsideWorkspace, ensureDirExists } from "./file-guards.js";
import {
  assertStateMigrated,
  envReport,
  loadMikanEnv,
  noPlatformsMessage,
  platformIsActive,
  readEnv,
  resolveLinkBaseUrl,
  resolveLinkListenHost,
  retiredEnvWarnings,
} from "./env-manifest.js";
import { configureHttpDispatcher, httpDispatcherSummary } from "./harness/http.js";
import { useJevModels } from "./harness/jev.js";
import { defaultModelsJsonPath, MikanModels } from "./harness/models.js";
import { RunEventHub } from "./harness/run-events.js";
import { doctor } from "./cli/doctor.js";
import { packageVersion } from "./package-version.js";
import { SandboxError } from "./sandbox/utils.js";
import { validateSandbox } from "./sandbox/registry.js";
import { helpText, resolveBoot } from "./cli/boot.js";
import { onboardInstallation } from "./cli/onboard.js";
import { ensureSecureStateDir, pinWorkspaceFiles } from "./cli/state-files.js";
import { bindOwnedFiles } from "./infrastructure/owned-files.js";
import { githubEgressInstallation } from "./sandbox/github-installation.js";
import {
  admittedOwnerWork,
  admittedWorkTools,
  cloudReadTools,
  cloudContext,
  verifiedComputerAdmission,
} from "./runtime/live-receipts.js";
import { interruptedTranscripts, personalToolInvocations } from "./sessions/session-store.js";
import { connectOwnerMcp } from "./harness/mcp.js";
import { createPersonalVault } from "./vault/personal-vault.js";
import { installAdmission, privateInstalls } from "./runtime/private-install.js";
import { freeInstallBytes, sweepInstallStages } from "./office/install-stage.js";
import { mutateOfficeSkill } from "./infrastructure/skill-tree.js";
import { withWorkspaceBrowser } from "./infrastructure/workspace-browser.js";
import { describeSkillDocuments } from "./harness/skills.js";
import { portalOfficeAccess } from "./office/portal-view.js";
import { runLocalOfficeCommand } from "./cli/office.js";
import { runSlackCommand } from "./cli/slack.js";
import {
  createOfficeAddress,
  assertWorkspaceChatMoved,
  bindJobRecovery,
  bindScheduleRecovery,
  createWorkspace,
  listRegisteredOffices,
  officeKey,
  registeredSlackAddresses,
  officesNotOwnedBy,
  assertPlatformName,
} from "./office/index.js";
import type { Office, PlatformName } from "./office/types.js";
import { createRunner } from "./harness/runner.js";
import { liveTeamTools } from "./runtime/team-guard.js";
import { teamGitHubTool } from "./runtime/team-github.js";
import { continueInDmTool } from "./runtime/dm-handoff.js";
import { teamMetabaseTools } from "./runtime/team-metabase.js";
import { publicOfficeJobs } from "./runtime/public-job.js";
import { createRegistrationSource } from "./runtime/registered-notice.js";

import { disclosePrivateReply } from "./harness/tools/secret-redaction.js";
import { createConversationRuntime, publicFileReceipt } from "./runtime/conversation-runtime.js";
import { captureError, shutdownObservability } from "./observability/index.js";
import { errorMessage, rejectionReasons } from "./unknown-values.js";

function startup<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    handleStartupError(error);
  }
}

const plan = startup(() => {
  const resolved = resolveBoot();
  if (resolved.mode === "run" && resolved.envFile) loadMikanEnv(resolved.envFile);
  return resolved;
});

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
const portalBaseUrl = LINK_BASE_URL || (LINK_PORT ? `http://localhost:${LINK_PORT}` : undefined);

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
  console.error(error instanceof Error ? `Error: ${error.message}` : String(error));
  process.exit(1);
}

if (plan.mode === "doctor") {
  console.log(doctor(plan.stateDir));
  process.exit(0);
}
if (plan.mode === "slack") {
  process.exit(await runSlackCommand(plan.slackArgs ?? []));
}

if (plan.mode === "office") {
  try {
    process.exit(
      await runLocalOfficeCommand(plan.stateDir, plan.officeArgs ?? [], GITHUB_AGENT_TOKEN),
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
  process.exit(await onboardInstallation(plan.stateDir, plan.workingDir));
}

const sandbox = plan.sandbox;
const stateDir = plan.stateDir;
const workingDir = plan.workingDir;
const stateFence = startup(() =>
  assertStateMigrated(stateDir, workingDir, () => listRegisteredOffices(stateDir).map(officeKey)),
);
ensureSecureStateDir(stateDir);
const settingsStore = startup(() => {
  assertStateDirOutsideWorkspace(stateDir, workingDir);
  assertWorkspaceChatMoved(stateDir, workingDir);
  return pinGlobalSettings(stateDir);
});

const hasSlack = platformIsActive("slack");
const hasTelegram = platformIsActive("telegram");
const hasDiscord = platformIsActive("discord");
const hasGithub = platformIsActive("github");

if (!hasSlack && !hasTelegram && !hasDiscord && !hasGithub) {
  console.error(noPlatformsMessage());
  process.exit(1);
}

const githubPolicy = startup(() => {
  if (!hasGithub) return undefined;
  const policy = loadGithubPolicy(settingsStore);
  if (!LINK_PORT)
    throw new Error("GitHub receives webhooks on the link server: set LINK_PORT and LINK_URL");
  return policy;
});

await validateSandbox(sandbox).catch(handleStartupError);

const hostLinks = openHostLinkTokens(stateDir);
process.once("exit", hostLinks.close);
const workspace = startup(() =>
  createWorkspace({
    root: workingDir,
    stateDir,
    files: {
      ...pinWorkspaceFiles(stateDir, workingDir, settingsStore.files),
      redactHistory: hostLinks.redact,
    },
  }),
);

scrubRunCredentials(stateDir);

const { sandbox: sandboxSettings } = startup(() => loadGlobalSettings(settingsStore));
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
const sandboxLimits =
  sandboxSettings?.cpus || sandboxSettings?.memory
    ? { cpus: sandboxSettings.cpus, memory: sandboxSettings.memory }
    : undefined;

const vault = createPersonalVault({
  unavailable: (error) => enrollment.unavailable(error),
  stateDir,
  endpoint: OPENCONNECTOR_ENDPOINT,
  adminToken: OPENCONNECTOR_ADMIN_TOKEN,
  pageOrigin: portalBaseUrl,
});
const provisioner = new DockerContainerManager(sandbox.image, {
  limits: sandboxLimits,
  workspaceRoot: workspace.root,
  networkPool: readEnv("SANDBOX_NETWORK_POOL"),
  githubEgress: vault.githubOwnerFor && githubEgressInstallation(vault.githubOwnerFor),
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
const desktop = new OfficeDesktop(provisioner);
const sandboxLaunch = new ActorExecutionResolver(provisioner, (...args) =>
  journal.recordComputerReadiness(...args),
);
const openDesktop = desktopTokenStore.bindLaunch(
  (target: Parameters<typeof sandboxLaunch.prepare>[0]) => sandboxLaunch.prepare(target),
  desktop,
);
const runEvents = new RunEventHub();
const adminTokenStore = new InMemoryAdminTokenStore(hostLinks.issue);
const tokenStores = [sessionViewTokenStore, desktopTokenStore, adminTokenStore];
setInterval(() => tokenStores.forEach((store) => store.purge()), 5 * 60 * 1000).unref();

const MANAGED_SANDBOX_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

const botsByPlatform: {
  slack?: SlackMessagingBotClass;
  telegram?: MessagingBot;
  discord?: MessagingBot;
  github?: GithubMessagingBot;
} = {};
const ingress = new NativeIngress();
const { connectNotices } = ingress;
const backgroundJobs = new BackgroundJobs(bindJobRecovery(workspace), connectNotices);

await provisioner.reconcile(workspace.root);
const stages = sweepInstallStages(workspace.root);
if (stages) log.logInfo(`Removed ${stages} interrupted install stages`);
backgroundJobs.restore();
await provisioner.stopIdle(MANAGED_SANDBOX_IDLE_TIMEOUT_MS);
setInterval(
  () => provisioner.stopIdle(MANAGED_SANDBOX_IDLE_TIMEOUT_MS),
  MANAGED_SANDBOX_IDLE_TIMEOUT_MS,
).unref();

function requireBot<T extends MessagingBot>(
  bot: T | undefined,
  platform: string,
  operation: string,
): T {
  if (!bot) throw new Error(`${operation}: the ${platform} platform is not running`);
  return bot;
}

const githubIssues = githubIssueToolScopes();
function buildPlatformToolPackFactories(platform: PlatformName): PlatformToolPackFactory[] {
  const factories: PlatformToolPackFactory[] = [];
  if (hasSlack) {
    const slackBot = () => requireBot(botsByPlatform.slack, "Slack", SLACK_BLOCKKIT_TOOL);
    const platformSlackOps: PlatformSlackOps = {
      postBlocks: async (store, { text, blocks }) => {
        const ts = await slackBot().postToolBlocks(store, text, blocks);
        return { ts };
      },
      updateBlocks: async (store, { ts, text, blocks }) => {
        await slackBot().updateToolBlocks(store, ts, text, blocks);
      },
      resolveMentions: (text) => slackBot().resolveMentions(text),
    };
    const slack = slackToolPackFactory(platform, platformSlackOps);
    if (slack) factories.push(slack);
  }
  if (!githubPolicy) return factories;
  const githubCapabilities = githubPolicy.capabilities;
  factories.push((invocation) =>
    createGithubToolPack(githubCapabilities, () => githubIssues.resolve(invocation()?.githubIssue)),
  );
  return factories;
}

const mikanModels = MikanModels.create({ modelsJsonPath: defaultModelsJsonPath(stateDir) });
useJevModels(mikanModels);

const installations = officeInstallations(workspace, installSessionStorage);
const officeRecords = installations.officeRecords;
const recoverSchedules = bindScheduleRecovery(workspace, readOfficeSchedules);
const journal = startTurnJournal(
  join(stateDir, "run-journal.sqlite"),
  officeRecords,
  ingress.evidence,
  SessionStore.settledAnswer,
  {
    disclosePrivateReply,
    planPrivateReply: ingress.planPrivateReply,
    connectSchedules: personalScheduleFiles({
      recover: recoverSchedules,
      bind: installations.schedulePublications(scheduleDirectory),
    }),
    publicFileReceipt: (message) => publicFileReceipt(handler, message),
  },
);
async function verifySlackTeamChannel(team: string, channel: string, user: string) {
  return slackMessagingBot?.verifyTeamChannel(team, channel, user) ?? false;
}

const teamMetabase = teamMetabaseTools({
  engine: personalToolInvocations(),
  policy: vault.teamPolicy(slackMetabaseBinding.bind(null, settingsStore)),
  verify: verifySlackTeamChannel,
  verifyChannel: async (team, channel) =>
    slackMessagingBot?.verifyInternalChannel(team, channel) ?? false,
  schedule: (address, occurrence, sessionKey) =>
    periodicRunDefinition(workspace.office(address).eventFiles(), address, occurrence, sessionKey),
  call: async (request) => vault.require().callTeamMetabase(request),
});
const native = ingress.bind({
  journal,
  installations,
  scheduledTools: (run) =>
    teamMetabase.scheduled({
      ...run,
      session: () => SessionStore.engineRegistration(run.sessionStorage(), run.sessionKey),
    }),
  loginDecision: async (actual) => vault.current?.loginDecision(actual),
  pendingGitHub: vault.pendingGitHub,
  githubCurrent: (installation, user, office, version) =>
    vault.current?.githubCurrent(installation, user, office, version),
});
const { enrollment } = native;
const personalEngine = personalToolInvocations();
const localWorkTools = admittedWorkTools(
  journal,
  personalEngine,
  provisioner.projectedJobs.bind(provisioner),
  vault.requestLogin,
  (source) => slackMessagingBot?.handoffs?.reporter(source),
);
const installs = privateInstalls({
  workspaceRoot: () => workspace.root,
  office(channel) {
    try {
      const { key, dir } = workspace.office(createOfficeAddress("slack", channel));
      return { key, dir };
    } catch {
      return undefined;
    }
  },
  available: () => !!vault.current?.cloudDownloads,
  cloudAccount: (person, office) => vault.current?.cloudAccount(person, office),
  downloadCloud: async (holder, request) => vault.require().downloadCloud(holder, request),
  installer: (options) => provisioner.installer(options),
  freeBytes: freeInstallBytes,
});
let eventScheduler: EventScheduler | undefined;
const eventsForOffice = (office: Office) =>
  new OfficeEventStore(office.eventFiles(), eventScheduler, journal.pendingSchedule);
process.once("exit", () => journal.close());
const handler: ConversationRuntime = createConversationRuntime(
  {
    models: { find: (provider, id) => mikanModels.find(provider, id) },
    githubCapabilities: githubPolicy?.capabilities,
    bindGithubIssue: githubPolicy
      ? (issue, current) =>
          githubIssues.bind(
            requireBot(botsByPlatform.github, "GitHub", "GitHub issue tools").ops,
            issue,
            current,
          )
      : undefined,
    startupTranscripts: registeredSlackAddresses(
      workspace,
      (lookup) => interruptedTranscripts(lookup, journal.ownsPrivateWork),
      officeRecords,
    ),
    slackStartup: hasSlack ? native.slackStartup : undefined,
    notices: native.notices,
    attachBytes: journal.attachBytes,
    teamTools: liveTeamTools(
      teamGitHubTool({
        engine: personalToolInvocations(),
        policy: vault.teamPolicy(slackGitHubBinding.bind(null, settingsStore)),
        verify: verifySlackTeamChannel,
        read: async (request) => vault.require().readTeamGitHub(request),
      }),
      continueInDmTool({
        engine: personalToolInvocations(),
        available: vault.available,
        verify: verifySlackTeamChannel,
        send: async (request) => (await slackMessagingBot?.handoffs?.send(request)) ?? "failed",
      }),
      teamMetabase.live,
    ),
    publicJobs: publicOfficeJobs({
      engine: personalToolInvocations(),
      open: provisioner.projectedJobs.bind(provisioner),
      read: SessionStore.engineRegistration,
      register: journal.registerPublicJob,
      finish: journal.finishPublicJob,
      delivery: createRegistrationSource(connectNotices),
    }),
    personalContext: (run, tools) => cloudContext(run, journal, tools, vault.current),
    personalTools: (run) =>
      localWorkTools(run).concat(cloudReadTools(run, journal, personalEngine, vault.current)),
    openOwnerMcp: async (run) => {
      const lease = await vault.current?.openOwnerMcp(run);
      return lease && connectOwnerMcp(lease);
    },
    runnerFactory: ({ address, ...input }) =>
      createRunner({
        ...input,
        office: workspace.office(address),
        models: mikanModels,
        eventTool: createEventTool(eventsForOffice(workspace.office(address))),
        execution: sandboxLaunch.session(address, provisioner),
        platformToolPackFactories: buildPlatformToolPackFactories(address.platform),
      }),
    sessionViewTokenStore,
    openDesktop,
    adminTokenStore,
    registerSlackSubmission: journal.registerSlackSubmission,
    withRunPublisher: runEvents.withPublisher.bind(runEvents),
    portalBaseUrl,
  },
  native.mountLive,
  native.mountPublic,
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
  log.logInfo(httpDispatcherSummary(httpIdleTimeoutMs, process.env));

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
    channelStreams: journal.channelStreams,
    claimPersonalSlash: (installation: string, occurrence: string) =>
      journal.claimPublic(JSON.stringify(["slack-personal-command", installation, occurrence])),
    receiptJournal: bindSlackReceiptJournal(receiptFiles.files),
    ...native.platform("slack"),
    installHost: installs,
    handoff: {
      pull: ({ channel: dm, installation, owner }, repository, number) =>
        provisioner.githubPullTitle(
          workspace.office(createOfficeAddress("slack", dm)).key,
          repository,
          number,
          { platform: "slack", installation, user: owner },
        ),
    },
    installIntake: (lookup) =>
      installations.installSlackIntake(
        lookup,
        journal.slackReceiptReads({
          receiptSubmission: SessionStore.receiptSubmission,
        }),
      ),
    installReplyHistory: installations.installSlackReply,
    installHistory: installations.installHistory,
    installJoinedHistory: installations.installJoinedHistory,
    appToken: slackAppToken,
    botToken: slackMessagingBotToken,
  });
  botsByPlatform.slack = slackMessagingBot;
  log.logInfo("Platform: Slack");
  const appSync = await syncSlackApp({
    stateDir,
    apps: slackAppApi(),
    bot: slackBotApi(slackMessagingBotToken),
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
    installIntake: installations.installTelegramIntake,
    ...native.platform("telegram"),
    token: telegramToken,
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
    installIntake: installations.installDiscordIntake,
    ...native.platform("discord"),
    token: discordToken,
    installOffice: installations.installDiscordOffice,
  });
  botsByPlatform.discord = discordMessagingBot;
  log.logInfo("Platform: Discord");
}
let receiveGithub: ((delivery: GithubWebhookDelivery) => Promise<void>) | undefined;
if (githubPolicy && GITHUB_AGENT_TOKEN) {
  botsByPlatform.github = new GithubMessagingBot(handler, {
    connectParticipation: installations.githubParticipation,
    ...native.platform("github"),
    token: GITHUB_AGENT_TOKEN,
    installIntake: installations.installGithubIntake,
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
      enrollmentPage: vault.enrollmentPage,
      sessionViewTokenStore,
      sessionViewInteractive: {
        connectPublic: native.connectViewer,
        interruptedViewer: journal.interruptedViewer,
        handler,
        botsByPlatform,
        runEvents: { subscribe: runEvents.subscribe.bind(runEvents) },
      },
      desktop: { tokenStore: desktopTokenStore, desktop },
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
              list: (office) => eventsForOffice(office).listSummaries(),
              delete: (office, name) => eventsForOffice(office).delete(name),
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

async function stopConversationIntake(): Promise<void> {
  const results = await Promise.allSettled([
    ...Object.values(botsByPlatform).map((bot) => bot.stop()),
    webServer ? closeWebServer(webServer, WEB_SERVER_CLOSE_GRACE_MS) : Promise.resolve(),
  ]);
  const failures = rejectionReasons(results);
  if (failures.length > 0) throw new AggregateError(failures, "Failed to stop conversation intake");
}

eventScheduler = new EventScheduler(recoverSchedules, connectNotices);
const slackMessagingBot = botsByPlatform.slack;
startup(() => stateFence.assertUnchanged());
eventScheduler.start();

const intake = new AbortController();
const shutdown = createProcessShutdownHandler({
  stop: () => {
    intake.abort();
    native.stop();
    const intakeStop = stopConversationIntake();
    return runShutdownSteps([
      {
        name: "event scheduler",
        run: async () => {
          eventScheduler?.stop();
          backgroundJobs.stop();
        },
      },
      { name: "conversation work", run: () => drainConversationWork(intakeStop, handler) },
      { name: "private installs", run: () => installs.close() },
      { name: "personal vault", run: vault.close },
    ]);
  },
  shutdownObservability: () => shutdownObservability(5000),
  captureError,
  warn: log.logWarning,
  exit: (code) => process.exit(code),
});

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

await vault.start(
  {
    ...enrollment.receipts,
    issueLinkToken: hostLinks.issue,
    computerAdmission: (projection) => verifiedComputerAdmission(journal, projection),
    ownerAdmission: (work) => admittedOwnerWork(journal, work),
    installAdmission,
  },
  intake.signal,
);
await Promise.all(
  Object.entries(botsByPlatform).map(async ([platform, bot]) => {
    if (intake.signal.aborted) return;
    try {
      await bot.start();
      if (!intake.signal.aborted) await native.ready(assertPlatformName(platform));
    } catch (err) {
      log.logWarning("Failed to start bot", errorMessage(err));
      if (!intake.signal.aborted) process.exit(1);
    }
  }),
);
if (!intake.signal.aborted) backgroundJobs.start();
