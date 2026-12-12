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
import { recordPlatformChannelKind } from "./projection.js";
import type { Workspace, OfficeAddress, PlatformChannelKind } from "./types.js";
import { storedOfficeRecords } from "./scope.js";
import { copySnapshotFiles } from "./snapshot-files.js";
import { loadOfficeVisibilityOverride } from "../settings/index.js";
import { publicSnapshotMount } from "./mount-plan.js";

interface Visibility {
  listedKind(channel: string): PlatformChannelKind | undefined;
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

function refreshListedKind(workspace: Workspace, binding: Binding, verifier?: Visibility) {
  if (
    !verifier ||
    binding.office.platform !== "slack" ||
    binding.installation !== verifier.installation
  )
    return;
  const kind = verifier.listedKind(binding.office.conversationId);
  if (kind && (binding.kind === "direct") === (kind === "im"))
    recordPlatformChannelKind(workspace.office(binding.office), kind);
}
interface GithubReceipt {
  conversation: string;
  installation: string;
  control: boolean;
}
function githubParticipation(registry: string, check: () => void) {
  return <H extends object>(lookup: (receipt: H) => GithubReceipt | undefined) =>
    function inspect(receipt: H) {
      const facts = lookup(receipt);
      if (arguments.length !== 1 || !facts?.installation) return;
      check();
      const office = { platform: "github" as const, conversationId: facts.conversation };
      const key = officeKey(office);
      const existing = readBinding(registry, key);
      if (existing && (existing.kind !== "shared" || existing.installation !== facts.installation))
        return;
      return Object.freeze({
        participating: !!existing,
        admit() {
          if (arguments.length || lookup(receipt) !== facts) return false;
          check();
          if (facts.control) {
            const current = readBinding(registry, key);
            return (
              !current || (current.kind === "shared" && current.installation === facts.installation)
            );
          }
          return bindFirst(registry, key, {
            office,
            kind: "shared",
            installation: facts.installation,
          });
        },
      });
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
    githubParticipation: githubParticipation(registry, check),
    installSlack(verifier: Visibility) {
      check();
      verifiers.set(verifier.installation, verifier);
      for (const key of readdirSync(registry)) {
        if (!isOfficeKey(key)) continue;
        const binding = readBinding(registry, key);
        if (binding) refreshListedKind(workspace, binding, verifier);
      }
    },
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
        if (!bindFirst(registry, officeKey(office), binding)) return undefined;
        refreshListedKind(workspace, binding, verifiers.get(binding.installation));
        return facts;
      };
    },
    officeRecords: storedOfficeRecords(workspace.stateDir, install, workspace, { capture }),
  };
}
