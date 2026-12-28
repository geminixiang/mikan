import * as disk from "../infrastructure/directory-descriptor.js";
import { createHash, randomBytes } from "node:crypto";
import {
  fstatSync,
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
  OfficeScheduleScan,
  PlatformName,
  UnsafeScheduleFile,
} from "./types.js";
import type { GithubConversationRef, Office, Workspace } from "./types.js";
import { JOB_JOURNAL_FILENAME, registeredJobJournals } from "./job-recovery.js";
import { bindOwnedFiles } from "../infrastructure/owned-files.js";
import type { OwnedFileAppend, OwnedFileRead, OwnedFileWrite } from "../infrastructure/types.js";
import { errorCode, isRecord } from "../unknown-values.js";

export const OFFICE_LOG_FILENAME = "log.jsonl";
const OFFICE_STATE_DIRNAME = "conversations";
export const OFFICE_SESSIONS_FILENAME = "sessions.db";
const OFFICE_KEY_VERSION = "v1";
const OFFICE_KEY_DOMAIN = "office-address-v1";
const OFFICE_KEY_DIGEST_LENGTH = 16;
const READABLE_ID_LENGTH = 32;
const PLATFORM_NAMES: ReadonlySet<string> = new Set<PlatformName>([
  "slack",
  "discord",
  "telegram",
  "github",
]);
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

export function isPlatformName(value: unknown): value is PlatformName {
  return typeof value === "string" && PLATFORM_NAMES.has(value);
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
  return join(stateDir, officeStateSubRoot(officeKey(address)));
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
  return addressMatches(validateOfficeAddress(left), validateOfficeAddress(right));
}

function addressMatches(a: OfficeAddress, b: OfficeAddress) {
  return a.platform === b.platform && a.conversationId === b.conversationId;
}

export function buildGithubConversationId(ref: GithubConversationRef): string {
  return `GH_${ref.owner.toLowerCase()}_${ref.repo.toLowerCase()}_${ref.number}`;
}

const GITHUB_CONVERSATION_ID_PATTERN = /^GH_([A-Za-z0-9-]+)_(.+)_(\d+)$/;

export function parseGithubConversationId(conversationId: string): GithubConversationRef {
  const [, owner, repo, number] = GITHUB_CONVERSATION_ID_PATTERN.exec(conversationId) ?? [];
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
  const offices = new Map<OfficeKey, Office>();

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

      let recorded = false;
      const dir = join(root, key);
      const conversationStateDir = join(stateDir, officeStateSubRoot(key));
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
        receiveFiles: (items: readonly IncomingAttachment[]) =>
          saveIncomingAttachments(office, items),
        ensure(): string {
          if (!recorded) {
            registry ??= OfficeRegistry.writable(stateDir, files.registry);
            registry.recordOffice(normalized);
            recorded = true;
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
  const stats = lstatSync(dir, { throwIfNoEntry: false });
  if (!stats) {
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

function validInstallation(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}
function sameInstallation(row: OfficeRecord, prior: OfficeRecord) {
  return (
    row.installation === prior.installation &&
    (row.installation !== undefined || row.login === prior.login)
  );
}

export class OfficeRegistry {
  private readonly root: string;
  private readonly lockPath: string;
  private readonly write: ((content: string) => void) | undefined;
  private readonly lockTimeoutMs: number;
  private offices: readonly OfficeRecord[];

  constructor(stateDir: string, options: OfficeRegistryOptions = {}) {
    const root = registryRoot(stateDir);
    this.root = root;
    this.lockPath = join(root, REGISTRY_LOCK_FILENAME);
    this.write = options.write;
    this.lockTimeoutMs = options.lockTimeoutMs ?? REGISTRY_LOCK_TIMEOUT_MS;
    this.offices = readOfficeRecords(root);
  }

  static writable(stateDir: string, files: OwnedFileWrite) {
    return new OfficeRegistry(stateDir, { write: registryWriter(files) });
  }

  recordOffice(address: OfficeAddress): OfficeRecord {
    const normalized = validateOfficeAddress(address);
    const existing = this.findOffice(normalized);
    if (existing) return existing;
    return this.withExclusiveLease(() => {
      const found = this.findOffice(normalized);
      if (found) return found;
      const record: OfficeRecord = Object.freeze({
        ...normalized,
        recordedAt: new Date().toISOString(),
      });
      this.replaceState([...this.offices, record]);
      return record;
    });
  }

  bindGithub(address: OfficeAddress, installation: number, login: string): boolean {
    const office = validateOfficeAddress(address);
    if (office.platform !== "github" || !validInstallation(installation) || !login.trim())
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
      this.replaceState([...this.offices.filter((r) => r !== old), row]);
      return true;
    });
  }
  prepareGithub(account: { id: number; login: string }, check: () => void) {
    check();
    const pending = () =>
      this.offices
        .filter((r) => r.platform === "github" && r.login && r.installation !== account.id)
        .toSorted((a, b) => a.conversationId.localeCompare(b.conversationId));
    const shown = pending(),
      first = shown[0];
    if (!first) return undefined;
    if (shown.some((row) => !sameInstallation(row, first)))
      throw new Error("Cannot identify a single prior GitHub installation");
    return {
      old: first.login + " (ID " + (first.installation ?? "unknown") + ")",
      offices: shown.map((r) => r.conversationId),
      apply: (verified: { id: number; login: string }) => {
        check();
        if (verified.id !== account.id || !validInstallation(verified.id) || !verified.login.trim())
          return false;
        return this.withExclusiveLease(() => {
          check();
          const rows = pending();
          if (
            rows.length !== shown.length ||
            rows.some(
              (r, i) =>
                r.conversationId !== shown[i]?.conversationId || !sameInstallation(r, first),
            )
          )
            return false;
          const selected = new Set(rows);
          this.replaceState(
            this.offices.map((r) =>
              selected.has(r) ? { ...r, installation: verified.id, login: verified.login } : r,
            ),
          );
          return true;
        });
      },
    };
  }
  getOffices(): readonly OfficeRecord[] {
    return this.offices;
  }

  private findOffice(address: OfficeAddress): OfficeRecord | undefined {
    return this.offices.find((record) => addressMatches(record, address));
  }

  private replaceState(offices: readonly OfficeRecord[]): void {
    const candidate = Object.freeze(offices.map((record) => Object.freeze({ ...record })));
    if (!this.write) throw new Error("Office registry is read-only without bound storage");
    this.write(`${JSON.stringify({ version: REGISTRY_VERSION, offices: candidate }, null, 2)}\n`);
    this.offices = candidate;
  }

  private withExclusiveLease<T>(operation: () => T): T {
    const release = acquireRegistryLease(this.lockPath, this.lockTimeoutMs);
    try {
      this.offices = readOfficeRecords(this.root);
      return operation();
    } finally {
      release();
    }
  }
}
export function readOfficeRecords(directory: string) {
  const registryPath = join(directory, REGISTRY_FILENAME);
  const raw = disk.withReaderIfPresent(
    registryPath,
    (reader) => {
      if (!disk.safeStateFile(fstatSync(reader))) throw new Error("Unsafe office registry");
      return readFileSync(reader, "utf8");
    },
    "Cannot open office registry",
  );
  if (raw === undefined) return Object.freeze([]);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid office registry JSON at ${registryPath}`, { cause: error });
  }
  return parseOfficeRecords(value, registryPath);
}

export function parseOfficeRecords(value: unknown, path: string): readonly OfficeRecord[] {
  if (!isRecord(value) || value.version !== REGISTRY_VERSION || !Array.isArray(value.offices)) {
    throw new Error(`Invalid office registry at ${path}`);
  }
  const offices = value.offices.map((entry) => parseOfficeRecord(entry, path));
  if (new Set(offices.map((record) => officeKey(record))).size !== offices.length) {
    throw new Error(`Duplicate office record in ${path}`);
  }
  return Object.freeze(offices);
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
    (installation !== undefined && (!validInstallation(installation) || !login))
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

function registryRoot(stateDir: string): string {
  const root = resolve(stateDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let stat;
  try {
    stat = lstatSync(root);
  } catch (error) {
    throw new Error(`State directory does not exist: ${root}`, { cause: error });
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`State directory must be a regular directory: ${root}`);
  }
  return root;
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
      if (errorCode(error) !== "EEXIST") throw error;
      if (registryLockIsStale(lockPath)) {
        rmSync(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline)
        throw new Error(`Timed out acquiring office registry lock: ${lockPath}`, { cause: error });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, REGISTRY_LOCK_RETRY_MS);
    }
  }
}

function releaseRegistryLease(lockPath: string, token: string): void {
  try {
    if (readFileSync(join(lockPath, "owner"), "utf8").trim() === token) {
      rmSync(lockPath, { recursive: true, force: true });
    }
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function registryLockIsStale(lockPath: string): boolean {
  let ownerDead: boolean | undefined;
  try {
    const owner = readFileSync(join(lockPath, "owner"), "utf8").trim();
    const pid = Number(owner.split(":", 1)[0]);
    if (Number.isInteger(pid) && pid > 0) {
      ownerDead = true;
      try {
        process.kill(pid, 0);
        ownerDead = false;
      } catch (error) {
        if (errorCode(error) === "EPERM") ownerDead = false;
      }
    }
  } catch {}
  try {
    const oldEnough = Date.now() - statSync(lockPath).mtimeMs >= REGISTRY_LOCK_STALE_MS;
    return ownerDead ?? oldEnough;
  } catch {
    return false;
  }
}

import type { OfficeScope, storedOfficeRecords } from "./scope.js";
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
      const kind = address.conversationId.startsWith("D") ? "direct" : "shared";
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
  return registeredJobJournals(workspace.stateDir, (key, content) =>
    bound(workspace).officeState(key).writeAtomic(JOB_JOURNAL_FILENAME, Buffer.from(content)),
  );
}

import type { pinEventRecordRoot } from "./registered-file.js";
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
  if (!disk.safeStateDirectory(initial)) throw new Error("Unsafe schedule installation");
  function recover(skipLeafReadDenied: boolean) {
    return disk.withDirectory(root, (fd, actual) => {
      if (!disk.sameBinding(actual, initial)) throw new Error("Schedule installation changed");
      const pinned = disk.descriptorDirectory(fd);
      const offices = readOfficeRecords(pinned);
      let accessDenied = false;
      const unsafe: UnsafeScheduleFile[] = [];
      const records = offices.flatMap((address) => {
        const scan = read(join(officeStateDir(root, address), "events"), disk.inodeId(actual));
        if ("leafReadDenied" in scan) {
          if (!skipLeafReadDenied) throw scan.leafReadDenied;
          accessDenied = true;
          return [];
        }
        accessDenied ||= scan.accessDenied;
        unsafe.push(...scan.unsafe);
        return scan.records.map((record) => ({ address, record }));
      });
      return { records, accessDenied, unsafe };
    });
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
  return readOfficeRecords(registryRoot(stateDir));
}
