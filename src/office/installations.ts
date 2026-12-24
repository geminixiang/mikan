import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { atomicWritePrivateFile } from "../file-guards.js";
import {
  bindSchedulePublication,
  OfficeRegistry,
  officeKey,
  registryWriter,
  workspaceFiles,
} from "./index.js";
import type { Workspace, OfficeAddress } from "./types.js";
import { storedOfficeRecords } from "./scope.js";
import { nativeIntake } from "./native-intake.js";
import { nativeReceiptOffice } from "./native-receipt-office.js";
import { githubIntake } from "./github-intake.js";
import { slackIntakeChat } from "./intake-chat.js";
import { pinOfficeChat } from "./chat-file.js";
import type { ConversationLogMessage } from "./types.js";

interface HistoryListing {
  installation: string;
  channels: readonly {
    id: string;
    kind: "direct" | "shared";
    fetch(): Promise<readonly ConversationLogMessage[]>;
  }[];
}
interface PublicFacts {
  kind: "direct" | "shared";
  platform: string;
  conversation: string;
  installation: string;
  nativeId?: string;
}
interface DirectFacts {
  office: { platform: string; conversationId: string };
  installation: string;
  occurrence: string;
  peer: string | null;
  user: string;
  origin: string;
  click?: Readonly<{ channel: string; message: string; actionId: string; value: string }>;
  kind: string;
}
interface Binding {
  publicSnapshotSeen?: true;
  privateWorkspace?: string;
  login?: string;
  kind: "direct" | "shared";
  office: OfficeAddress;
  installation: string;
}
function privateDir(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Unsafe Office installation registry");
  return stat;
}
function readBinding(path: string, key: string): Binding | undefined {
  let fd: number;
  try {
    fd = openSync(
      join(path, key),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > 4096 ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      throw new Error("Unsafe Office installation record");
    const record: Binding = JSON.parse(readFileSync(fd, "utf8"));
    if (record.publicSnapshotSeen !== undefined && record.publicSnapshotSeen !== true)
      throw Error("Invalid snapshot history");
    if (officeKey(record.office) !== key || !record.installation.trim())
      throw new Error("Foreign Office installation record");
    return record;
  } finally {
    closeSync(fd);
  }
}
function workspaceIdentity(dir: string) {
  const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.uid !== BigInt(process.getuid!()) || stat.mode & 0o022n)
    return undefined;
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}
function initialBinding(workspace: Workspace, record: Binding) {
  if (record.office.platform !== "slack" || record.kind !== "direct") return record;
  const office = workspace.office(record.office);
  if (
    lstatSync(office.stateDir, { throwIfNoEntry: false }) ||
    lstatSync(office.dir, { throwIfNoEntry: false })
  )
    return record;
  if (!workspaceIdentity(workspace.root)) return record;
  if (new OfficeRegistry(workspace.stateDir).getOffices().some((r) => officeKey(r) === office.key))
    return record;
  mkdirSync(office.dir, { mode: 0o700 });
  return { ...record, privateWorkspace: workspaceIdentity(office.dir) };
}
function bindFirst(workspace: Workspace, path: string, key: string, record: Binding) {
  if (record.office.platform === "github") return false;
  if (!readBinding(path, key)) {
    try {
      atomicWritePrivateFile(
        join(path, key),
        JSON.stringify(initialBinding(workspace, record)),
        true,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  const saved = readBinding(path, key);
  return saved?.kind === record.kind && saved.installation === record.installation;
}
function ingressOffice(facts: DirectFacts | PublicFacts | undefined) {
  if (!facts?.installation.trim()) return undefined;
  const direct = "office" in facts;
  if (
    direct &&
    (facts.kind !== "direct" ||
      !(
        facts.origin === "own_message" ||
        (facts.origin === "human_file" && facts.office.platform === "slack") ||
        (facts.origin === "owner_action" &&
          facts.click?.channel === facts.office.conversationId &&
          facts.click.message &&
          facts.click.actionId &&
          facts.click.value)
      ) ||
      !facts.peer ||
      facts.peer !== facts.user)
  )
    return undefined;
  if (!(direct ? facts.occurrence : facts.nativeId)?.trim()) return undefined;
  const platform = direct ? facts.office.platform : facts.platform;
  if (
    platform !== "slack" &&
    platform !== "discord" &&
    platform !== "telegram" &&
    platform !== "github"
  )
    return undefined;
  const office = {
    platform,
    conversationId: direct ? facts.office.conversationId : facts.conversation,
  } satisfies OfficeAddress;

  return office;
}
function pinRegistry(registry: string) {
  const original = privateDir(registry);
  return () => {
    const now = lstatSync(registry);
    if (
      !now.isDirectory() ||
      now.dev !== original.dev ||
      now.ino !== original.ino ||
      now.uid !== original.uid ||
      now.mode !== original.mode
    )
      throw new Error("Stale office installation registry");
  };
}

interface GithubReceipt {
  login: string;
  conversation: string;
  installation: string;
  control: boolean;
}
function githubParticipation(workspace: Workspace, check: () => void) {
  const { stateDir } = workspace;
  return <H extends object>(lookup: (receipt: H) => GithubReceipt | undefined) =>
    function inspect(receipt: H) {
      const facts = lookup(receipt);
      if (arguments.length !== 1 || !facts?.installation) return;
      check();
      const office = { platform: "github" as const, conversationId: facts.conversation };
      const id = Number(facts.installation);
      if (!Number.isSafeInteger(id) || id <= 0 || String(id) !== facts.installation) return;
      const existing = new OfficeRegistry(stateDir)
        .getOffices()
        .find((r) => r.platform === "github" && r.conversationId === office.conversationId);
      if (existing?.login && existing.installation !== id) return;
      return Object.freeze({
        participating: existing?.installation === id,
        admit() {
          if (arguments.length || lookup(receipt) !== facts) return false;
          check();
          if (facts.control) {
            const row = new OfficeRegistry(stateDir)
              .getOffices()
              .find((r) => r.platform === "github" && r.conversationId === office.conversationId);
            return !row?.login || row.installation === id;
          }
          return new OfficeRegistry(stateDir, {
            write: registryWriter(workspaceFiles(workspace).registry),
          }).bindGithub(office, id, facts.login);
        },
      });
    };
}
function officeHistory(workspace: Workspace, registry: string, check: () => void) {
  function historyHandles(source: () => HistoryListing | undefined, joined: boolean) {
    return async function* () {
      const listing = source();
      if (!listing?.installation) return;
      for (const channel of listing.channels) {
        const address = { platform: "slack", conversationId: channel.id } as const;
        const key = officeKey(address);
        function matches() {
          check();
          const binding = readBinding(registry, key);
          return binding?.installation === listing?.installation && binding?.kind === channel.kind;
        }
        if (joined) {
          check();
          if (
            !bindFirst(workspace, registry, key, {
              office: address,
              installation: listing.installation,
              kind: channel.kind,
            })
          )
            continue;
          workspace.office(address).ensure();
        }
        if (!matches()) continue;
        const file = pinOfficeChat(workspace, address);
        let active = true;
        try {
          yield Object.freeze({
            async appendFetched() {
              if (arguments.length || !active || !matches())
                throw new Error("Invalid history operation");
              active = false;
              const lines = await channel.fetch();
              if (!matches()) throw new Error("Stale history binding");
              const seen = new Set<string>();
              for (const raw of file.read().split("\n")) {
                try {
                  const ts = JSON.parse(raw).ts;
                  if (typeof ts === "string") seen.add(ts);
                } catch {
                  continue;
                }
              }
              let count = 0;
              for (const entry of lines) {
                if (!entry.ts || seen.has(entry.ts)) continue;
                file.append(`${JSON.stringify(entry)}\n`);
                seen.add(entry.ts);
                count++;
              }
              return count;
            },
          });
        } finally {
          active = false;
          file.close();
        }
      }
    };
  }
  return {
    installHistory: (source: () => HistoryListing | undefined) => historyHandles(source, false),
    installJoinedHistory: (source: () => HistoryListing | undefined) =>
      historyHandles(source, true),
  };
}

function intakeInstallation(workspace: Workspace, registry: string, check: () => void) {
  return (
    office: OfficeAddress,
    installation: string,
    kind: "direct" | "shared" = "shared",
    login?: string,
  ) => {
    check();
    const key = officeKey(office);
    if (
      !installation ||
      !bindFirst(workspace, registry, key, { office, installation, kind, login })
    )
      return undefined;
    return () => {
      check();
      const binding = readBinding(registry, key);
      return binding?.kind === kind && binding.installation === installation;
    };
  };
}

function personalGitAdmission(workspace: Workspace, registry: string, check: () => void) {
  return function permitsPersonalGit(address: OfficeAddress, installation: string) {
    if (address.platform !== "slack") return true;
    try {
      check();
      const binding = readBinding(registry, officeKey(address));
      return (
        binding?.kind === "direct" &&
        binding.installation === installation &&
        binding.publicSnapshotSeen !== true &&
        binding.privateWorkspace !== undefined &&
        binding.privateWorkspace === workspaceIdentity(workspace.office(address).dir)
      );
    } catch {
      return false;
    }
  };
}
import { slackReplyTransport } from "./slack-reply.js";
export function officeInstallations(
  workspace: Workspace,
  install: Parameters<typeof storedOfficeRecords>[1],
) {
  const registry = join(workspace.stateDir, "office-installations");
  const check = pinRegistry(registry);
  const githubBound = (office: OfficeAddress, installation: string) =>
    new OfficeRegistry(workspace.stateDir)
      .getOffices()
      .some(
        (r) =>
          r.platform === "github" &&
          r.conversationId === office.conversationId &&
          r.installation !== undefined &&
          String(r.installation) === installation,
      );
  const admit = intakeInstallation(workspace, registry, check);
  const permitsPersonalGit = personalGitAdmission(workspace, registry, check);
  return {
    permitsPersonalGit,
    conflictsWithScheduledInstallation(office: OfficeAddress, installation: string | undefined) {
      check();
      const saved = readBinding(registry, officeKey(office));
      return saved !== undefined && saved.installation !== installation;
    },
    schedulePublications<F>(
      open: (dir: string, identity: string) => { publish(name: string, write: () => void): F },
    ) {
      return bindSchedulePublication(
        workspace,
        (office, installation) => {
          check();
          const saved = readBinding(registry, officeKey(office));
          return saved?.kind === "direct" && saved.installation === installation;
        },
        open,
      );
    },
    githubParticipation: githubParticipation(workspace, check),
    ...officeHistory(workspace, registry, check),
    installSlackReply: slackReplyTransport(workspace),
    installSlackIntake: slackIntakeChat(
      workspace,
      admit,
      storedOfficeRecords(workspace.stateDir, install),
    ),
    installTelegramIntake: nativeIntake("telegram", workspace, admit),
    installDiscordIntake: nativeIntake("discord", workspace, admit),
    installDiscordOffice: nativeReceiptOffice("discord", workspace, admit),
    installGithubIntake: githubIntake(workspace, (office, installation) => () => {
      check();
      return githubBound(office, installation);
    }),
    nativeIngress<H, F extends DirectFacts | PublicFacts>(lookup: (actual: H) => F | undefined) {
      return (actual: H) => {
        const facts = lookup(actual);
        const office = ingressOffice(facts);
        if (!office || !facts) return undefined;
        check();
        const binding: Binding = {
          office,
          kind: facts.kind === "direct" ? "direct" : "shared",
          installation: facts.installation,
        };
        if ("office" in facts && facts.origin === "owner_action") {
          const registered = readBinding(registry, officeKey(office));
          return registered?.kind === "direct" && registered.installation === binding.installation
            ? facts
            : undefined;
        }
        if (office.platform === "github")
          return githubBound(office, binding.installation) ? facts : undefined;
        if (!bindFirst(workspace, registry, officeKey(office), binding)) return undefined;
        return facts;
      };
    },
    officeRecords: storedOfficeRecords(workspace.stateDir, install, workspace, {
      permitsPersonalGit,
    }),
  };
}
