import {
  constants,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { officeKey, isOfficeKey } from "./index.js";
import type { Workspace, OfficeAddress } from "./types.js";
import { storedOfficeRecords } from "./scope.js";
import { copySnapshotFiles } from "./snapshot-files.js";
import { githubIntake } from "./github-intake.js";
import { slackIntakeChat } from "./intake-chat.js";
import { pinOfficeChat } from "./chat-file.js";
import type { ConversationLogMessage } from "./types.js";
import { loadOfficeVisibilityOverride } from "../settings/index.js";
import { publicSnapshotMount } from "./projection.js";

interface HistoryListing {
  installation: string;
  channels: readonly {
    id: string;
    kind: "direct" | "shared";
    fetch(): Promise<readonly ConversationLogMessage[]>;
  }[];
}
interface Visibility {
  installation: string;
  capture(
    installation: string,
    channel: string,
  ): Promise<{ publishable(): Promise<boolean>; current(): boolean } | undefined>;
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
  kind: string;
}
interface Binding {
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
    if (officeKey(record.office) !== key || !record.installation.trim())
      throw new Error("Foreign Office installation record");
    return record;
  } finally {
    closeSync(fd);
  }
}
function bindFirst(path: string, key: string, record: Binding) {
  if (!readBinding(path, key)) {
    const tmp = join(path, randomUUID());
    writeFileSync(tmp, JSON.stringify(record), { flag: "wx", mode: 0o600 });
    try {
      linkSync(tmp, join(path, key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    } finally {
      unlinkSync(tmp);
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
      facts.origin !== "own_message" ||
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
            !bindFirst(registry, key, {
              office: address,
              installation: listing.installation,
              kind: channel.kind,
            })
          )
            continue;
          workspace.office(address).ensure();
        }
        if (!matches()) continue;
        const file = pinOfficeChat(workspace.root, address);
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

function sharedInstallation(registry: string, check: () => void) {
  return (office: OfficeAddress, installation: string) => {
    check();
    const key = officeKey(office);
    if (!installation || !bindFirst(registry, key, { office, installation, kind: "shared" }))
      return undefined;
    return () => {
      check();
      const binding = readBinding(registry, key);
      return binding?.kind === "shared" && binding.installation === installation;
    };
  };
}

export function publicOfficeSnapshots(
  workspace: Workspace,
  install: Parameters<typeof storedOfficeRecords>[1],
) {
  const registry = join(workspace.stateDir, "office-installations");
  const check = pinRegistry(registry);
  const verifiers = new Map<string, Visibility>();
  async function capture(viewer: OfficeAddress, installation: string) {
    check();
    const key = officeKey(viewer);
    const owner = readBinding(registry, key);
    const verifier =
      owner?.installation === installation && viewer.platform === "slack"
        ? verifiers.get(owner.installation)
        : undefined;
    const mounts: { source: string; target: string; readOnly: true; conversationId: string }[] = [];
    const guards: (() => boolean)[] = [];
    const allowance = { entries: 0, bytes: 0 };
    let staging: string | undefined;
    const close = () => {
      if (staging) rmSync(staging, { recursive: true, force: true });
    };
    try {
      if (verifier)
        for (const other of readdirSync(registry)) {
          if (other === key || !isOfficeKey(other)) continue;
          const source = readBinding(registry, other);
          if (
            source?.kind !== "shared" ||
            source.office.platform !== "slack" ||
            source.installation !== verifier.installation
          )
            continue;
          const office = workspace.office(source.office);
          const eligible = () =>
            verifiers.get(source.installation) === verifier &&
            loadOfficeVisibilityOverride(office) !== "private";
          if (!eligible()) continue;
          const proof = await verifier.capture(source.installation, source.office.conversationId);
          if (!proof) continue;
          staging ??= mkdtempSync(join(registry, "snapshot-"));
          const dest = join(staging, other);
          try {
            await copySnapshotFiles(workspace.root, other, dest, allowance);
          } catch {
            rmSync(dest, { recursive: true, force: true });
            continue;
          }
          if (!eligible() || !(await proof.publishable())) {
            rmSync(dest, { recursive: true, force: true });
            continue;
          }
          guards.push(() => proof.current() && eligible());
          mounts.push(publicSnapshotMount(other, dest, source.office.conversationId));
        }
      return {
        mounts,
        close,
        check() {
          check();
          if (!guards.every((test) => test())) throw new Error("Stale public projection");
        },
      };
    } catch (err) {
      close();
      throw err;
    }
  }
  return {
    ...officeHistory(workspace, registry, check),
    installSlackIntake: slackIntakeChat(workspace, sharedInstallation(registry, check)),
    installGithubIntake: githubIntake(workspace, sharedInstallation(registry, check)),
    installSlack(verifier: Visibility) {
      verifiers.set(verifier.installation, verifier);
    },
    nativeIngress<H, F extends DirectFacts | PublicFacts>(lookup: (actual: H) => F | undefined) {
      return (actual: H) => {
        const facts = lookup(actual);
        const office = ingressOffice(facts);
        if (!office || !facts) return undefined;
        check();
        return bindFirst(registry, officeKey(office), {
          office,
          kind: facts.kind === "direct" ? "direct" : "shared",
          installation: facts.installation,
        })
          ? facts
          : undefined;
      };
    },
    officeRecords: storedOfficeRecords(workspace.stateDir, install, workspace, { capture }),
  };
}
