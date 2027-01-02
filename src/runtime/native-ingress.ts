import {
  divertEnrollmentCommands,
  enrollmentDelivery,
  loginDecisionOf,
} from "../adapters/enrollment-commands.js";
import type {
  ConnectNativeSource,
  NativeRecovery,
  NativeSource,
  PublicConnection,
} from "../adapters/types.js";
import { createIdentity } from "../identity/index.js";
import type { Cause, Identity, VerifiedInteraction } from "../identity/types.js";
import { logWarning } from "../log.js";
import type { officeInstallations } from "../office/installations.js";
import type { PlatformName } from "../office/types.js";
import type { createConversationRuntime } from "./conversation-runtime.js";
import { enrollmentRouting } from "./enrollment-routing.js";
import { noticeTransportRegistry } from "./registered-notice.js";
import { enrollmentNoticeDelivery } from "./reply-outbox.js";
import type {
  BindNoticeTarget,
  ConnectNotices,
  ConversationRuntimeOptions,
  LiveReceiptOptions,
} from "./types.js";

type MountPublic = NonNullable<Parameters<typeof createConversationRuntime>[2]>;
type LiveBinding = Omit<LiveReceiptOptions<VerifiedInteraction, Cause>, "consume">;
interface NativeBindings extends Pick<LiveBinding, "journal" | "pendingGitHub" | "githubCurrent"> {
  installations: Pick<
    ReturnType<typeof officeInstallations>,
    "officeRecords" | "nativeIngress" | "conflictsWithScheduledInstallation"
  >;
  scheduledTools?: Parameters<typeof noticeTransportRegistry>[3];
  project?(address: { platform: string; conversationId: string }): boolean;
  loginDecision(actual: VerifiedInteraction): Promise<string | undefined>;
}

export class NativeIngress {
  readonly #sources: NativeSource[] = [];
  readonly #recoveries: NativeRecovery[] = [];
  readonly #planners = new Map<string, (text: string) => string[]>();
  #notices?: ConnectNotices;
  readonly connectNotices: ConnectNotices = (lookup) => (actual) =>
    this.#notices ? this.#notices(lookup)(actual) : async () => "closed";

  readonly evidence = (actual: VerifiedInteraction) => {
    for (const source of this.#sources) {
      const facts = source.evidence(actual);
      if (facts) return facts;
    }
    return undefined;
  };
  readonly planPrivateReply = (platform: string, text: string, installation: string) => {
    const planner = this.#planners.get(JSON.stringify([platform, installation]));
    if (!planner) throw Error("No bound final presentation planner");
    return planner(text);
  };

  #register(source: NativeSource) {
    this.#sources.push(source);
    if (!source.recovery) return;
    this.#recoveries.push(source.recovery);
    const { platform, installation, planFinalParts } = source.recovery;
    if (planFinalParts)
      this.#planners.set(JSON.stringify([platform, installation]), planFinalParts);
  }

  #enrollment(identity: Identity) {
    const sourceOf = (actual: VerifiedInteraction) =>
      this.#sources.find((source) => source.evidence(actual) !== undefined);
    const { route, unavailable, ...receipts } = enrollmentRouting<VerifiedInteraction, Cause>({
      ...identity,
      evidence: (actual) => sourceOf(actual)?.evidence(actual),
      delivery: (actual) => enrollmentDelivery(sourceOf(actual)?.delivery(actual)),
    });
    return {
      route,
      unavailable,
      receipts: {
        ...receipts,
        connectNotices: enrollmentNoticeDelivery(this.#recoveries),
        readLoginDecision: (actual: VerifiedInteraction) =>
          loginDecisionOf(sourceOf(actual), actual),
      },
    };
  }

  bind(options: NativeBindings) {
    const { journal, installations, scheduledTools, loginDecision, pendingGitHub, githubCurrent } =
      options;
    const { officeRecords, nativeIngress } = installations;
    const transports = noticeTransportRegistry(
      journal,
      officeRecords,
      installations.conflictsWithScheduledInstallation,
      scheduledTools,
    );
    const identity = createIdentity({
      evidence: this.evidence,
      hostRecords: journal.facts,
      clock: () => Date.now(),
    });
    const { route, ...enrollment } = this.#enrollment(identity);
    const ticks = new Set<NodeJS.Timeout>();
    let stopped = false;

    let inspectStartup: Parameters<BindNoticeTarget>[0] | undefined;
    let startupTarget: ReturnType<BindNoticeTarget> | undefined;
    let resumeSlack: (() => Promise<void>) | undefined;
    const slackStartup: NonNullable<ConversationRuntimeOptions["slackStartup"]> = {
      bind(inspect) {
        inspectStartup = inspect;
        return (actual) => startupTarget?.(actual);
      },
      install(ready) {
        resumeSlack = ready;
      },
      admit: journal.admitNotice,
    };

    let connectLive: ConnectNativeSource;
    let publicRun: Parameters<MountPublic>[0];
    const mountLive = (install: (binding: LiveBinding) => Promise<void>) => {
      connectLive = async (native) => {
        if (stopped) return;
        const source = { ...native, evidence: nativeIngress(native.evidence) };
        this.#register(source);
        if (source.recovery?.platform === "slack") await resumeSlack?.();
        if (stopped) return;
        return install({
          ...identity,
          journal,
          source: divertEnrollmentCommands(source, route, loginDecision, "native", options.project),
          pendingGitHub,
          githubCurrent,
          installRegisteredTick(tick) {
            ticks.add(setInterval(tick, 1000).unref());
          },
          queue(commit) {
            void commit().catch(() => logWarning("Live receipt run failed"));
          },
        });
      };
    };

    const mountPublic: MountPublic = (install) => {
      publicRun = install;
    };
    const connectViewer: PublicConnection = ({ lookup }) =>
      publicRun(lookup, journal.claimPublic, officeRecords);
    const connectPublic: PublicConnection = ({ lookup }) =>
      publicRun(nativeIngress(lookup), journal.claimPublic, officeRecords, journal.publicFailure);

    return {
      slackStartup,
      notices: {
        connect: transports.connect,
        install: (connect: ConnectNotices) => {
          this.#notices = connect;
        },
      },
      mountLive,
      mountPublic,
      connectViewer,
      enrollment,
      platform(platform: PlatformName) {
        return {
          connectPublic,
          connectLive: platform === "github" ? undefined : connectLive,
          installNoticeTarget(bind: BindNoticeTarget) {
            transports.install(platform, bind);
            if (platform === "slack" && inspectStartup) startupTarget = bind(inspectStartup);
          },
        };
      },
      ready: (platform: PlatformName) => transports.ready(platform, this.connectNotices),
      stop() {
        stopped = true;
        for (const timer of ticks) clearInterval(timer);
        ticks.clear();
      },
    };
  }
}
