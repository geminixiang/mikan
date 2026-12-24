import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type {
  OfficeAddress,
  OfficeKey,
  OfficeRecord,
  OfficeRegistryState,
  OfficeScheduleScan,
  PlatformName,
} from "./types.js";
import type { GithubConversationRef, Office, Workspace } from "./types.js";
import { JOB_JOURNAL_FILENAME, registeredJobJournals } from "./job-recovery.js";
import { descriptorDirectory } from "../infrastructure/directory-descriptor.js";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
import type { OwnedFileAppend, OwnedFileRead, OwnedFileWrite } from "../infrastructure/types.js";
import { isRecord } from "../unknown-values.js";

export const OFFICE_LOG_FILENAME = "log.jsonl";
const OFFICE_STATE_DIRNAME = "conversations";
export const OFFICE_SESSIONS_FILENAME = "sessions.db";
const OFFICE_KEY_VERSION = "v1";
const OFFICE_KEY_DOMAIN = "office-address-v1";
const OFFICE_KEY_DIGEST_LENGTH = 16;
const READABLE_ID_LENGTH = 32;
const PLATFORM_NAMES = new Set<PlatformName>(["slack", "discord", "telegram", "github"]);
const OFFICE_KEY_PATTERN =
  /^v1-(slack|discord|telegram|github)-[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{16}$/;

export function createOfficeAddress(platform: PlatformName, conversationId: string): OfficeAddress {
  assertPlatformName(platform);
  assertConversationId(conversationId);
  return Object.freeze({ platform, conversationId });
}

export function validateOfficeAddress(value: unknown): OfficeAddress {
  if (!isRecord(value)) throw new Error("Office address must be an object");
  if (typeof value.platform !== "string") {
    throw new Error("Office address platform must be a string");
  }
  if (typeof value.conversationId !== "string") {
    throw new Error("Office address conversation id must be a string");
  }
  return createOfficeAddress(assertPlatformName(value.platform), value.conversationId);
}

function isPlatformName(value: unknown): value is PlatformName {
  return typeof value === "string" && PLATFORM_NAMES.has(value as PlatformName);
}

export function assertPlatformName(value: string): PlatformName {
  if (!isPlatformName(value)) throw new Error(`Unsupported platform: ${JSON.stringify(value)}`);
  return value;
}

function isUnsafeConversationIdChar(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return character === "/" || character === "\\" || code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

export function assertConversationId(value: string): string {
  if (value.length === 0 || value === "." || value === "..") {
    throw new Error("Conversation id must be non-empty and not a path marker");
  }
  if ([...value].some(isUnsafeConversationIdChar)) {
    throw new Error("Conversation id must not contain path separators or control characters");
  }
  return value;
}

export function officeKey(address: OfficeAddress): OfficeKey {
  const normalized = validateOfficeAddress(address);
  const readable = readableConversationId(normalized.conversationId);
  const digest = createHash("sha256")
    .update(`${OFFICE_KEY_DOMAIN}\0${normalized.platform}\0${normalized.conversationId}`)
    .digest("hex")
    .slice(0, OFFICE_KEY_DIGEST_LENGTH);
  return `${OFFICE_KEY_VERSION}-${normalized.platform}-${readable}-${digest}` as OfficeKey;
}

export function assertWorkspaceChatMoved(stateDir: string, workspaceRoot: string) {
  const ref = "host-chat-v1";
  const binding = bindOwnedFiles(
    realpathSync(stateDir),
    [{ ref, modes: ["read", "create"], maxBytes: 1 }],
    { readableByOthers: true },
  );
  try {
    const record = binding.files.read(ref);
    if (record) {
      if (record[0] !== 1) throw Error("Invalid host chat cutover record");
      return;
    }

    for (const name of readdirSync(workspaceRoot)) {
      if (!isOfficeKey(name)) continue;
      const path = join(workspaceRoot, name);
      if (!lstatSync(path).isDirectory())
        throw Error("Expected a regular office directory during history preflight");
      if (lstatSync(join(path, OFFICE_LOG_FILENAME), { throwIfNoEntry: false }))
        throw Error(
          "Workspace chat log found. Stop the old daemon and sandboxes, back up state and workspace together, then follow the host history cutover in the 2.0 upgrade guide. Never overwrite a host log.",
        );
    }
    binding.files.create(ref, Uint8Array.of(1));
  } finally {
    binding.close();
  }
}
export function officeDir(workspaceRoot: string, address: OfficeAddress): string {
  return join(workspaceRoot, officeKey(address));
}

export function officeStateDir(stateDir: string, address: OfficeAddress): string {
  return join(stateDir, OFFICE_STATE_DIRNAME, officeKey(address));
}

export function officesNotOwnedBy(offices: readonly Office[], uid: number): string[] {
  return offices.flatMap((office) => {
    try {
      return statSync(office.dir).uid === uid ? [] : [office.dir];
    } catch {
      return [];
    }
  });
}

export function sameOffice(left: OfficeAddress, right: OfficeAddress): boolean {
  const leftAddress = validateOfficeAddress(left);
  const rightAddress = validateOfficeAddress(right);
  return (
    leftAddress.platform === rightAddress.platform &&
    leftAddress.conversationId === rightAddress.conversationId
  );
}

export function buildGithubConversationId(ref: GithubConversationRef): string {
  return `GH_${ref.owner.toLowerCase()}_${ref.repo.toLowerCase()}_${ref.number}`;
}

const GITHUB_CONVERSATION_ID_PATTERN = /^GH_([A-Za-z0-9-]+)_(.+)_(\d+)$/;

export function parseGithubConversationId(conversationId: string): GithubConversationRef {
  const match = GITHUB_CONVERSATION_ID_PATTERN.exec(conversationId);
  if (!match) {
    throw new Error(`Not a GitHub conversation id: ${conversationId}`);
  }
  const [, owner, repo, number] = match;
  if (owner === undefined || repo === undefined || number === undefined) {
    throw new Error(`Not a GitHub conversation id: ${conversationId}`);
  }
  return {
    owner: owner.toLowerCase(),
    repo: repo.toLowerCase(),
    number: Number(number),
  };
}

export function isOfficeKey(value: unknown): value is OfficeKey {
  return typeof value === "string" && OFFICE_KEY_PATTERN.test(value);
}

function readableConversationId(conversationId: string): string {
  const readable = conversationId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, READABLE_ID_LENGTH)
    .replace(/-+$/g, "");
  return readable || "conversation";
}

export const RESERVED_WORKSPACE_NAMES: ReadonlySet<string> = Object.freeze(
  new Set(["skills", "events", "agents", "MEMORY.md"]),
);

type OfficeStateFiles = OwnedFileRead & OwnedFileWrite & OwnedFileAppend;

export interface WorkspaceFiles {
  redactHistory(line: string): string;
  readonly eventRecords: ReturnType<typeof pinEventRecordRoot>["bind"];
  readonly registry: OwnedFileRead & OwnedFileWrite;
  readonly globalSettings: OwnedFileRead & OwnedFileWrite;
  officeState(key: string): OfficeStateFiles;
  officeAttachments(key: string): OwnedFileWrite;
  slackBlockKit(key: string): OfficeStateFiles;
}
interface CreateWorkspaceOptions {
  root: string;
  stateDir: string;
  files: WorkspaceFiles;
}
const boundFiles = new WeakMap<Workspace, WorkspaceFiles>();
const officeStorage = new WeakMap<
  Office,
  { state: OfficeStateFiles; attachments: OwnedFileWrite; slackBlockKit: OfficeStateFiles }
>();
function bound(workspace: Workspace) {
  const files = boundFiles.get(workspace);
  if (!files) throw new Error("Workspace storage is not bound");
  return files;
}
export function workspaceFiles(workspace: Workspace) {
  const { registry, globalSettings } = bound(workspace);
  return { registry, globalSettings };
}
export function writeHistoryLine(
  workspace: Workspace,
  line: string,
  write: (line: string) => void,
) {
  write(bound(workspace).redactHistory(line));
}
export function officeFiles(office: Office) {
  const files = officeStorage.get(office);
  if (!files) throw new Error("Office storage is not bound");
  return files;
}
export const officeStateSubRoot = (key: string) => [OFFICE_STATE_DIRNAME, key].join("/");
export const SLACK_BLOCKKIT_DIRNAME = "slack-blockkit";
export const slackBlockKitSubRoot = (key: string) => [SLACK_BLOCKKIT_DIRNAME, key].join("/");
export const officeStateRefPattern = (leaf: string) => [OFFICE_STATE_DIRNAME, "*", leaf].join("/");
export const registryWriter = (state: OwnedFileWrite) => (content: string) =>
  state.writeAtomic(REGISTRY_FILENAME, Buffer.from(content));

export function createWorkspace(options: CreateWorkspaceOptions): Workspace {
  const { root, stateDir, files } = options;
  let registry: OfficeRegistry | undefined;
  const recorded = new Set<string>();
  const offices = new Map<string, Office>();

  const workspace: Workspace = Object.freeze({
    root,
    stateDir,
    memoryPath: join(root, "MEMORY.md"),
    skillsDir: join(root, "skills"),
    reservedNames: RESERVED_WORKSPACE_NAMES,
    office(address: OfficeAddress): Office {
      const normalized = validateOfficeAddress(address);
      const key = officeKey(normalized);
      const existing = offices.get(key);
      if (existing) return existing;

      const dir = join(root, key);
      const conversationStateDir = join(stateDir, OFFICE_STATE_DIRNAME, key);
      const office: Office = Object.freeze({
        address: normalized,
        key,
        dir,
        memoryPath: join(dir, "MEMORY.md"),
        skillsDir: join(dir, "skills"),
        sessionsPath: join(conversationStateDir, OFFICE_SESSIONS_FILENAME),
        attachmentsDir: join(dir, "attachments"),
        logPath: join(conversationStateDir, OFFICE_LOG_FILENAME),
        stateDir: conversationStateDir,
        workspace,
        eventFiles: () => files.eventRecords(office),
        bindScheduleRecord(name: string) {
          if (
            !name.endsWith(".json") ||
            name.includes("/") ||
            name.includes("\\") ||
            name.includes("..") ||
            name.includes("\0")
          )
            throw new Error("Invalid schedule record name");
          const ref = "events/" + name;
          return Object.freeze({
            create(content: string) {
              officeFiles(office).state.create(ref, Buffer.from(content));
            },
            replace(content: string) {
              officeFiles(office).state.writeAtomic(ref, Buffer.from(content));
            },
          });
        },
        receiveFiles: (items: readonly IncomingAttachment[]) =>
          saveIncomingAttachments(office, items),
        ensure(): string {
          if (!recorded.has(key)) {
            registry ??= new OfficeRegistry(stateDir, { write: registryWriter(files.registry) });
            registry.recordOffice(normalized);
            recorded.add(key);
          }
          ensureRegularOfficeDirectory(dir);
          ensureRegularOfficeDirectory(join(stateDir, OFFICE_STATE_DIRNAME));
          ensureRegularOfficeDirectory(conversationStateDir);
          return dir;
        },
      });
      officeStorage.set(office, {
        state: files.officeState(key),
        attachments: files.officeAttachments(key),
        slackBlockKit: files.slackBlockKit(key),
      });
      offices.set(key, office);
      return office;
    },
  });
  boundFiles.set(workspace, files);
  return workspace;
}

function ensureRegularOfficeDirectory(dir: string): void {
  let stats;
  try {
    stats = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Office directory must be a regular non-symlink directory: ${dir}`);
  }
}

import { saveIncomingAttachments } from "./receipt-files.js";
import type { IncomingAttachment } from "./types.js";

const REGISTRY_VERSION = 1;
import { REGISTRY_FILENAME } from "./registry-file.js";
const REGISTRY_LOCK_FILENAME = ".office-registry.lock";
const REGISTRY_LOCK_RETRY_MS = 25;
const REGISTRY_LOCK_TIMEOUT_MS = 5_000;
const REGISTRY_LOCK_STALE_MS = 60_000;

interface OfficeRegistryOptions {
  write?: (content: string) => void;
  lockTimeoutMs?: number;
}

export class OfficeRegistry {
  private readonly stateDir: string;
  private readonly registryPath: string;
  private readonly lockPath: string;
  private readonly write: ((content: string) => void) | undefined;
  private readonly lockTimeoutMs: number;
  private state: OfficeRegistryState;

  constructor(stateDir: string, options: OfficeRegistryOptions = {}) {
    this.stateDir = resolve(stateDir);
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    assertRegularDirectory(this.stateDir, "State directory");
    this.registryPath = resolve(this.stateDir, REGISTRY_FILENAME);
    this.lockPath = join(this.stateDir, REGISTRY_LOCK_FILENAME);
    this.write = options.write;
    this.lockTimeoutMs = options.lockTimeoutMs ?? REGISTRY_LOCK_TIMEOUT_MS;
    this.state = this.readState();
  }

  recordOffice(address: OfficeAddress): OfficeRecord {
    const normalized = validateOfficeAddress(address);
    const existing = this.findOffice(normalized);
    if (existing) return existing;
    return this.withExclusiveLease(() => {
      const found = this.findOffice(normalized);
      if (found) return found;
      const record: OfficeRecord = Object.freeze({
        platform: normalized.platform,
        conversationId: normalized.conversationId,
        recordedAt: new Date().toISOString(),
      });
      this.replaceState([...this.state.offices, record]);
      return record;
    });
  }

  bindGithub(address: OfficeAddress, installation: number, login: string): boolean {
    const office = validateOfficeAddress(address);
    if (
      office.platform !== "github" ||
      !Number.isSafeInteger(installation) ||
      installation <= 0 ||
      !login.trim()
    )
      return false;
    return this.withExclusiveLease(() => {
      const old = this.findOffice(office);
      if (old?.login && old.installation !== installation) return false;
      if (old?.installation === installation && old.login === login) return true;
      const row = {
        ...office,
        recordedAt: old?.recordedAt ?? new Date().toISOString(),
        installation,
        login,
      };
      this.replaceState([...this.state.offices.filter((r) => r !== old), row]);
      return true;
    });
  }
  prepareGithub(account: { id: number; login: string }, check: () => void) {
    check();
    const pending = () =>
      this.state.offices
        .filter((r) => r.platform === "github" && r.login && r.installation !== account.id)
        .toSorted((a, b) => a.conversationId.localeCompare(b.conversationId));
    const shown = pending(),
      first = shown[0];
    if (!first) return undefined;
    if (
      shown.some(
        (r) =>
          r.installation !== first.installation ||
          (r.installation === undefined && r.login !== first.login),
      )
    )
      throw new Error("Cannot identify a single prior GitHub installation");
    return {
      old: first.login + " (ID " + (first.installation ?? "unknown") + ")",
      offices: shown.map((r) => r.conversationId),
      apply: (verified: { id: number; login: string }) => {
        check();
        if (
          verified.id !== account.id ||
          !Number.isSafeInteger(verified.id) ||
          verified.id <= 0 ||
          !verified.login.trim()
        )
          return false;
        return this.withExclusiveLease(() => {
          check();
          const rows = pending();
          if (
            rows.length !== shown.length ||
            rows.some(
              (r, i) =>
                r.conversationId !== shown[i]?.conversationId ||
                r.installation !== shown[i]?.installation ||
                (r.installation === undefined && r.login !== shown[i]?.login),
            )
          )
            return false;
          const selected = new Set(rows);
          this.replaceState(
            this.state.offices.map((r) =>
              selected.has(r) ? { ...r, installation: verified.id, login: verified.login } : r,
            ),
          );
          return true;
        });
      },
    };
  }
  getOffices(): readonly OfficeRecord[] {
    return this.state.offices;
  }

  private findOffice(address: OfficeAddress): OfficeRecord | undefined {
    return this.state.offices.find(
      (record) =>
        record.platform === address.platform && record.conversationId === address.conversationId,
    );
  }

  private replaceState(offices: readonly OfficeRecord[]): void {
    const candidate = freezeState(offices);
    if (!this.write) throw new Error("Office registry is read-only without bound storage");
    this.write(`${JSON.stringify(candidate, null, 2)}\n`);
    this.state = candidate;
  }

  private withExclusiveLease<T>(operation: () => T): T {
    const release = acquireRegistryLease(this.lockPath, this.lockTimeoutMs);
    try {
      this.state = this.readState();
      return operation();
    } finally {
      release();
    }
  }

  private readState(): OfficeRegistryState {
    return readRegistryState(this.registryPath);
  }
}
function readRegistryState(registryPath: string) {
  let fd: number;
  try {
    fd = openSync(registryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return freezeState([]);
    throw new Error("Cannot open office registry", { cause: error });
  }
  let raw: string;
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o022) !== 0
    )
      throw new Error("Unsafe office registry");
    raw = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid office registry JSON at ${registryPath}`, { cause: error });
  }
  return parseRegistryState(value, registryPath);
}

function freezeState(offices: readonly OfficeRecord[]): OfficeRegistryState {
  return Object.freeze({
    version: REGISTRY_VERSION as 1,
    offices: Object.freeze(offices.map((record) => Object.freeze({ ...record }))),
  });
}

export function parseRegistryState(value: unknown, path: string): OfficeRegistryState {
  if (!isRecord(value) || value.version !== REGISTRY_VERSION || !Array.isArray(value.offices)) {
    throw new Error(`Invalid office registry at ${path}`);
  }
  const offices = value.offices.map((entry) => parseOfficeRecord(entry, path));
  if (new Set(offices.map((record) => officeKey(record))).size !== offices.length) {
    throw new Error(`Duplicate office record in ${path}`);
  }
  return freezeState(offices);
}

function parseOfficeRecord(value: unknown, path: string): OfficeRecord {
  if (!isRecord(value)) throw new Error(`Invalid office record in ${path}`);
  if (
    typeof value.platform !== "string" ||
    typeof value.conversationId !== "string" ||
    typeof value.recordedAt !== "string"
  ) {
    throw new Error(`Invalid office record fields in ${path}`);
  }
  const { installation, login } = value;
  if (
    (login !== undefined &&
      (value.platform !== "github" || typeof login !== "string" || !login.trim())) ||
    (installation !== undefined &&
      (typeof installation !== "number" ||
        !Number.isSafeInteger(installation) ||
        installation <= 0 ||
        !login))
  )
    throw new Error(`Invalid GitHub installation in ${path}`);
  return Object.freeze({
    installation,
    login,
    platform: assertPlatformName(value.platform),
    conversationId: assertConversationId(value.conversationId),
    recordedAt: value.recordedAt,
  });
}

function assertRegularDirectory(path: string, label: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    throw new Error(`${label} does not exist: ${path}`, { cause: error });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a regular directory: ${path}`);
  }
}

function claimRegistryLock(lockPath: string, token: string): void {
  mkdirSync(lockPath, { mode: 0o700 });
  try {
    writeFileSync(join(lockPath, "owner"), `${token}\n`, { mode: 0o600 });
  } catch (error) {
    rmSync(lockPath, { recursive: true, force: true });
    throw error;
  }
}

function acquireRegistryLease(lockPath: string, timeoutMs: number): () => void {
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${randomBytes(8).toString("hex")}`;

  for (;;) {
    try {
      claimRegistryLock(lockPath, token);
      return () => releaseRegistryLease(lockPath, token);
    } catch (error) {
      awaitFreeRegistryLock(lockPath, deadline, error);
    }
  }
}

function awaitFreeRegistryLock(lockPath: string, deadline: number, error: unknown): void {
  if (!isErrno(error, "EEXIST")) throw error;
  if (registryLockIsStale(lockPath)) {
    rmSync(lockPath, { recursive: true, force: true });
    return;
  }
  if (Date.now() >= deadline) {
    throw new Error(`Timed out acquiring office registry lock: ${lockPath}`, { cause: error });
  }
  sleepSync(REGISTRY_LOCK_RETRY_MS);
}

function releaseRegistryLease(lockPath: string, token: string): void {
  try {
    if (readFileSync(join(lockPath, "owner"), "utf8").trim() === token) {
      rmSync(lockPath, { recursive: true, force: true });
    }
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
}

function registryLockIsStale(lockPath: string): boolean {
  let ownerKnown = false;
  let ownerAlive = false;
  try {
    const owner = readFileSync(join(lockPath, "owner"), "utf8").trim();
    const pid = Number(owner.split(":", 1)[0]);
    if (Number.isInteger(pid) && pid > 0) {
      ownerKnown = true;
      try {
        process.kill(pid, 0);
        ownerAlive = true;
      } catch (error) {
        if (isErrno(error, "EPERM")) ownerAlive = true;
      }
    }
  } catch {}
  try {
    const oldEnough = Date.now() - statSync(lockPath).mtimeMs >= REGISTRY_LOCK_STALE_MS;
    return ownerKnown ? !ownerAlive : oldEnough;
  } catch {
    return false;
  }
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

import type { OfficeScope, storedOfficeRecords } from "./scope.js";
import { readPlatformChannelKind } from "./projection.js";
export function registeredSlackAddresses<T extends { sessionKey: string }>(
  workspace: Workspace,
  connect: (lookup: (ref: object) => Office | undefined) => (ref: object) => AsyncIterable<T>,
  officeRecords: ReturnType<typeof storedOfficeRecords>,
) {
  const issued = new WeakMap<object, Office>();
  const read = connect((ref) => issued.get(ref));
  const { stateDir, office } = workspace;
  return async function* enumerate() {
    if (arguments.length) return;
    for (const record of listRegisteredOffices(stateDir)) {
      if (record.platform !== "slack") continue;
      const ref = Object.freeze({});
      const registered = office(record);
      issued.set(ref, registered);
      const address = registered.address;
      const kind =
        address.conversationId.startsWith("D") || readPlatformChannelKind(registered) === "im"
          ? "direct"
          : "shared";
      try {
        for await (const transcript of read(ref)) {
          const facts = { office: address, kind, sessionKey: transcript.sessionKey } as const;
          const enter = officeRecords((candidate) =>
            candidate === transcript ? facts : undefined,
          );
          yield {
            ...transcript,
            withOffice: <R>(consume: (scope: OfficeScope) => R) => enter(transcript, consume),
          };
        }
      } finally {
        issued.delete(ref);
      }
    }
  };
}

export function bindJobRecovery(workspace: Workspace) {
  return registeredJobJournals({
    state: workspace.stateDir,
    recoveryRegistry: (root) => readRegistryState(join(root, REGISTRY_FILENAME)).offices,
    officeKey,
    replaceJournal: (key, content) =>
      bound(workspace).officeState(key).writeAtomic(JOB_JOURNAL_FILENAME, Buffer.from(content)),
  });
}

import type { pinEventRecordRoot } from "./registered-file.js";
export function bindSchedulePublication<F>(
  workspace: Workspace,
  registered: (office: OfficeAddress, installation: string) => boolean,
  open: (dir: string, identity: string) => { publish(name: string, write: () => void): F },
) {
  const root = lstatSync(workspace.stateDir, { bigint: true });
  const identity = `${root.dev}:${root.ino}`;
  return (
    lookup: (
      record: object,
    ) => { office: OfficeAddress; owner: string; peer: string; installation: string } | undefined,
  ) =>
    (record: object) => {
      const facts = lookup(record);
      if (
        !facts ||
        !facts.owner ||
        facts.owner !== facts.peer ||
        !registered(facts.office, facts.installation)
      )
        throw new Error("No live private schedule registration");
      const office = workspace.office(facts.office);
      office.ensure();
      const files = open(join(office.stateDir, "events"), identity);
      return Object.freeze({
        address: office.address,
        publish(name: string, content: string) {
          const live = lookup(record);
          if (
            !live ||
            live.installation !== facts.installation ||
            !registered(office.address, live.installation) ||
            live.owner !== facts.owner ||
            live.peer !== facts.peer ||
            !sameOffice(live.office, office.address)
          )
            throw new Error("Schedule registration expired");
          const writer = office.bindScheduleRecord(name);
          return files.publish(name, () => writer.create(content));
        },
      });
    };
}

interface StoredSchedule {
  readonly filename: string;
  readonly file: { readonly content: string; current(): boolean; retire(): void };
}
export function bindScheduleRecovery<T extends StoredSchedule>(
  workspace: Workspace,
  read: (directory: string, rootIdentity: string) => OfficeScheduleScan<T>,
) {
  const root = workspace.stateDir;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const initial = lstatSync(root, { bigint: true });
  if (
    !initial.isDirectory() ||
    initial.uid !== BigInt(process.getuid!()) ||
    (initial.mode & 0o022n) !== 0n
  )
    throw new Error("Unsafe schedule installation");
  function recover(skipLeafReadDenied: boolean) {
    const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const actual = fstatSync(fd, { bigint: true });
      if (
        actual.dev !== initial.dev ||
        actual.ino !== initial.ino ||
        actual.uid !== initial.uid ||
        actual.mode !== initial.mode
      )
        throw new Error("Schedule installation changed");
      const pinned = descriptorDirectory(fd);
      const offices = readRegistryState(join(pinned, REGISTRY_FILENAME)).offices;
      let accessDenied = false;
      const records = offices.flatMap((address) => {
        const scan = read(
          join(officeStateDir(root, address), "events"),
          `${actual.dev}:${actual.ino}`,
        );
        if ("leafReadDenied" in scan) {
          if (!skipLeafReadDenied) throw scan.leafReadDenied;
          accessDenied = true;
          return [];
        }
        accessDenied ||= scan.accessDenied;
        return scan.records.map((record) => ({ address, record }));
      });
      return { records, accessDenied };
    } finally {
      closeSync(fd);
    }
  }
  return Object.assign(
    function () {
      if (arguments.length) throw new Error("Schedule recovery takes no selector");
      return recover(false);
    },
    { forRegisteredTick: () => recover(true) },
  );
}
export function listRegisteredOffices(stateDir: string): readonly OfficeRecord[] {
  return new OfficeRegistry(stateDir).getOffices();
}

function isErrno(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
