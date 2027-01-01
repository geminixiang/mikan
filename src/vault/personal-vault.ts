import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { logWarning } from "../log.js";
import { errorMessage } from "../unknown-values.js";
import { pinMintJournals } from "./connector-binding/journal.js";
import { mountPersonalVault, type VaultHooks, type VaultReceipts } from "./personal-kernel.js";
import { openInstallationSigningKey } from "./signing-key.js";
import { personalStartupWarning } from "./startup-diagnostic.js";

interface Config {
  stateDir: string;
  endpoint?: string;
  adminToken?: string;
  pageOrigin?: string;
  fetch?: typeof fetch;
  unavailable(error?: unknown): string;
}
type Mounted = Awaited<ReturnType<typeof mountPersonalVault>>;
type Hooks = VaultHooks & VaultReceipts;
type Current = Pick<
  Mounted,
  | "openOwnerMcp"
  | "cloudDownloads"
  | "cloudReads"
  | "readCloudRepository"
  | "cloudAccount"
  | "cloudMcpConfigured"
  | "loginState"
  | "loginDecision"
  | "githubCurrent"
>;

function configuredMount({ stateDir, endpoint, adminToken, pageOrigin, fetch }: Config) {
  if (!endpoint || !adminToken || !pageOrigin) return;
  return async (hooks: Hooks) => {
    const issuer = new URL(endpoint).href;
    const root = join(realpathSync(stateDir), "personal-vault");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const journals = pinMintJournals(root);
    try {
      const { key, quarantined } = openInstallationSigningKey(root);
      if (quarantined)
        logWarning(
          "The personal vault signing key was missing; earlier personal grants were quarantined and are no longer used",
          "each person must run /login again",
        );
      const mounted = await mountPersonalVault({
        ...hooks,
        adminToken,
        pageOrigin,
        fetch,
        endpoint: issuer,
        issuerIdentity: issuer,
        stateDir: root,
        journalFiles: journals.files,
        publicJournalFiles: journals.files,
        signingKey: key,
        clock: () => Date.now(),
      });
      return { mounted, journals };
    } catch (error) {
      journals.close();
      throw error;
    }
  };
}

export function createPersonalVault(config: Config) {
  const { endpoint, adminToken, unavailable } = config;
  const mount = configuredMount(config);
  let mounting: ReturnType<typeof start> | undefined;
  let closing: Promise<void> | undefined;
  let active: Mounted | undefined;
  let intake: AbortSignal | undefined;
  let poll: NodeJS.Timeout | undefined;
  const stopped = () => !!closing || !!intake?.aborted;
  const enrollment = () => (stopped() ? undefined : active);

  function stopEnrollment() {
    clearInterval(poll);
    unavailable();
  }

  async function start(hooks: Hooks, signal?: AbortSignal) {
    intake = signal;
    if (intake?.aborted) return stopEnrollment();
    intake?.addEventListener("abort", stopEnrollment, { once: true });
    if (!endpoint && !adminToken) return;
    if (!mount) {
      unavailable();
      logWarning(
        "Personal accounts are unavailable. Set OPENCONNECTOR_ENDPOINT, OPENCONNECTOR_ADMIN_TOKEN and LINK_URL, or unset both OpenConnector variables.",
      );
      return;
    }
    const lease = await mount({
      ...hooks,
      installReceipt(receive) {
        if (!stopped()) hooks.installReceipt(receive);
      },
    }).catch((error) => logWarning(stopped() ? personalStartupWarning(error) : unavailable(error)));
    if (!lease || stopped()) return lease;
    active = lease.mounted;
    poll = setInterval(() => {
      void enrollment()
        ?.poll()
        .catch((error) => {
          if (!stopped())
            logWarning("Personal account enrollment poll failed", errorMessage(error));
        });
    }, 5000).unref();
    return lease;
  }

  async function stop() {
    intake?.removeEventListener("abort", stopEnrollment);
    if (!intake?.aborted) stopEnrollment();
    active = undefined;
    const lease = await mounting;
    mounting = undefined;
    if (!lease) return;
    try {
      await lease.mounted.close();
    } finally {
      lease.journals.close();
    }
  }

  return {
    async start(hooks: Hooks, signal?: AbortSignal) {
      if (!closing) await (mounting ??= start(hooks, signal));
    },
    close() {
      return (closing ??= stop());
    },
    garOwnerFor: (projection: object) => enrollment()?.garOwnerFor(projection),
    githubOwnerFor: mount ? (projection: object) => active?.githubOwnerFor(projection) : undefined,
    available: () => !!active,
    teamPolicy<T>(lookup: (team: string, channel: string) => T) {
      return (team: string, channel: string) => active && lookup(team, channel);
    },
    require(): Pick<Mounted, "readTeamGitHub" | "callTeamMetabase"> {
      if (!active) throw Error("OpenConnector unavailable");
      return active;
    },
    get current(): Current | undefined {
      return active;
    },
    enrollmentPage: async (request: Request) =>
      enrollment()?.handlePage(request) ?? new Response(null, { status: 404 }),
    requestLogin: async (work: object, service: string) =>
      enrollment()?.requestLogin(work, service) ??
      "Personal accounts are unavailable. Ask the operator to check OpenConnector.",
    pendingGitHub: (installation: string) => enrollment()?.pendingGitHub(installation) ?? [],
  };
}
