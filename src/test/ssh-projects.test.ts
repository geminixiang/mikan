import { sshArguments } from "@earendil-works/pi-env";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { readSshProjects, verifySshProject } from "../sandbox/ssh-projects.js";

const address = { platform: "slack", conversationId: "D1" };
const ed25519 =
  "machine ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINdamAGCsQq31Uv+08lkBzoO4XLz2qYjJa8CGmj3B1Ea";
const ecdsa =
  "machine ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBGsX0fLhLEJH+Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/UfU=";
const rsa = `machine ssh-rsa ${Buffer.concat([
  Buffer.from("000000077373682d727361000000030100010000010100", "hex"),
  Buffer.alloc(256, 0xab),
]).toString("base64")}`;

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ssh-projects-")));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const workspace = join(root, "workspace");
  mkdirSync(state);
  mkdirSync(workspace);
  const config = join(state, "ssh-projects.json");
  const target = {
    host: "dev.example.com",
    user: "dev",
    port: 22,
    identityFile: join(root, "identity"),
    knownHostsFile: join(root, "known hosts"),
    hostKeyAlias: "machine",
  };
  writeFileSync(target.identityFile, "placeholder", { mode: 0o600 });
  writeFileSync(target.knownHostsFile, `${ed25519}\n`, { mode: 0o644 });
  const entry = { office: "D1", user: "U1", installation: "T1", cwd: "/home/dev/my app", target };
  function write(...projects: unknown[]) {
    writeFileSync(config, JSON.stringify({ projects }), { mode: 0o600 });
  }
  const load = () => readSshProjects(state, workspace);
  return { state, workspace, entry, target, config, write, load };
}

test("only the configured Slack DM selects the frozen startup binding", () => {
  const { load, write, entry, config, state } = fixture();
  const absent = load();
  write(entry);
  expect(absent(address)).toBeUndefined();
  const select = load();
  expect(select.hasOwner("T1", "U1")).toBe(true);
  expect(select.hasOwner("T1", "U2")).toBe(false);
  expect(select.hasOwner("T2", "U1")).toBe(false);
  const binding = select(address)!;
  expect(binding).toEqual({
    ...entry,
    stateDir: state,
    id: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(Object.isFrozen(binding)).toBe(true);
  expect(Object.isFrozen(binding.target)).toBe(true);
  expect(select({ ...address, platform: "discord" })).toBeUndefined();
  expect(select({ ...address, conversationId: "D2" })).toBeUndefined();
  expect(select({ ...address, conversationId: "C1" })).toBeUndefined();
  rmSync(config);
  expect(select(address)).toBe(binding);
  verifySshProject(binding);
});

test("revision is independent of JSON field order and comments but pins every binding", () => {
  const { load, entry, target, write } = fixture();
  write(entry);
  const binding = load()(address)!;
  writeFileSync(target.knownHostsFile, `# operator\n${ed25519} trusted\r\n`);
  write({ ...entry, target: Object.fromEntries(Object.entries(target).toReversed()) });
  expect(load()(address)?.id).toBe(binding.id);
  for (const change of [
    { cwd: "/home/dev/other" },
    { user: "W2" },
    { installation: "T2" },
    { target: { ...target, host: "::1" } },
    { target: { ...target, user: "another" } },
    { target: { ...target, port: 2222 } },
  ]) {
    write({ ...entry, ...change });
    expect(load()(address)!.id).not.toBe(binding.id);
  }
  write(entry);
  writeFileSync(target.knownHostsFile, ecdsa);
  expect(() => verifySshProject(binding)).toThrow();
  expect(load()(address)!.id).not.toBe(binding.id);
  writeFileSync(target.knownHostsFile, ed25519);
  chmodSync(target.identityFile, 0o644);
  expect(() => verifySshProject(binding)).toThrow();
});

test("a malformed or ambiguous operator file never disables a binding silently", () => {
  const { config, load, write, entry, target } = fixture();
  for (const text of [
    "{",
    "{}",
    '{"projects":[],"projects":[]}',
    '{"projects":[],"\\u0070rojects":[]}',
    '{"projects":[],"ssh":"other"}',
    "projects: []",
    '{"projects":[],}',
  ]) {
    writeFileSync(config, text, { mode: 0o600 });
    expect(load).toThrow(/ssh-projects.json/);
  }
  for (const change of [
    { office: "C1" },
    { user: "" },
    { installation: "wrong team" },
    { id: "chosen" },
    { cwd: "relative" },
    { cwd: "/bad\npath" },
    { cwd: "/bad/../other" },
    { cwd: "/\ud800" },
    ...[
      { host: "-F" },
      { host: "someone@example.com" },
      { host: "host name" },
      { user: "-o" },
      { port: 0 },
      { port: 65536 },
      { port: 1.1 },
      { hostKeyAlias: "*" },
      { identityFile: "relative" },
      { knownHostsFile: "~/.ssh/known_hosts" },
      { configFile: "other" },
      { ssh: "other" },
      { controlPath: "other" },
      { identityAgent: "other" },
    ].map((fields) => ({ target: { ...target, ...fields } })),
  ]) {
    write({ ...entry, ...change });
    expect(load).toThrow();
  }
  write(entry, { ...entry, installation: "T2" });
  expect(load).toThrow(/duplicate/i);
});

test("different Slack owners cannot share the same remote login even through an alias", () => {
  const { entry, target, load, write } = fixture();
  const second = {
    ...entry,
    office: "D2",
    cwd: "/other",
    target: { ...target, host: "alias.example.com" },
  };
  write(entry, second);
  expect(load()({ ...address, conversationId: "D2" })?.cwd).toBe("/other");
  write(entry, { ...second, user: "U2" });
  expect(load).toThrow();
  write(entry, { ...second, installation: "T2" });
  expect(load).toThrow();
  write(entry, { ...second, user: "U2", target: { ...target, user: "other" } });
  expect(load()(address)).toBeDefined();
});

test("pi-env passes percent signs in operator file names as literal SSH tokens", () => {
  const { entry, target, write, load } = fixture();
  const identityFile = `${target.identityFile}-%h`;
  const knownHostsFile = `${target.knownHostsFile}-%h`;
  renameSync(target.identityFile, identityFile);
  renameSync(target.knownHostsFile, knownHostsFile);
  write({ ...entry, target: { ...target, identityFile, knownHostsFile } });
  const args = sshArguments(load()(address)!.target);
  expect(args).toContain(`IdentityFile="${identityFile.replaceAll("%", "%%")}"`);
  expect(args).toContain(`UserKnownHostsFile="${knownHostsFile.replaceAll("%", "%%")}"`);
});

test("OpenSSH validates the public pin, not a local approximation of key structure", () => {
  const { entry, target, write, load } = fixture();
  write(entry);
  for (const line of [ed25519, rsa, ecdsa]) {
    writeFileSync(target.knownHostsFile, `${line} ignored comment`);
    const project = load()(address)!;
    verifySshProject(project);
    const mismatch = line === rsa ? "ssh-ed25519" : "ssh-rsa";
    writeFileSync(target.knownHostsFile, line.replace(/ [^ ]+ /, ` ${mismatch} `));
    expect(() => verifySshProject(project)).toThrow();
    expect(load).toThrow();
  }
  writeFileSync(target.knownHostsFile, "machine ssh-rsa AAAAB3NzaC1yc2EAAAABAwAAAAEF");
  expect(load).toThrow(/Malformed SSH host key/);
});

test("one literal host pin, never a wildcard, authority, multiple keys or unrelated alias", () => {
  const { entry, target, load, write } = fixture();
  write(entry);
  for (const text of [
    "",
    "# no pins",
    "machine ssh-ed25519 not-a-key",
    "machine ssh-ed25519 AAAA",
    `@cert-authority ${ed25519}`,
    `*,${ed25519}`,
    `${ed25519}\n${ecdsa}`,
    ed25519.replace("machine", "*"),
    ed25519.replace("machine", "other"),
    ed25519.replace("ssh-ed25519", "ssh-rsa"),
    ed25519.slice(0, -4),
    `${ed25519}AAAA`,
    `\u00a0${ed25519}`,
  ]) {
    writeFileSync(target.knownHostsFile, text);
    expect(load).toThrow();
  }
});

test.each(["config", "identityFile", "knownHostsFile"] as const)(
  "%s must be an operator-controlled file",
  (name) => {
    const { entry, target, load, write, config } = fixture();
    write(entry);
    const path = name === "config" ? config : target[name];
    chmodSync(path, name === "knownHostsFile" ? 0o666 : 0o644);
    expect(load).toThrow();
    chmodSync(path, 0o600);
    linkSync(path, path + ".other");
    expect(load).toThrow();
    rmSync(path);
    symlinkSync(path + ".other", path);
    expect(load).toThrow();
    rmSync(path + ".other");
    expect(load).toThrow();
  },
);

test("the pin cannot point to an identity, even another binding's", () => {
  const { entry, target, write, load } = fixture();
  chmodSync(target.knownHostsFile, 0o600);
  write(entry, {
    ...entry,
    office: "D2",
    target: { ...target, identityFile: target.knownHostsFile },
  });
  expect(load).toThrow(/identity cannot be used as a host pin/);
});

test("unsafe directory changes and unusable identity files fail closed before connection", () => {
  const { entry, target, write, load, state } = fixture();
  const identityFile = join(state, "identity");
  renameSync(target.identityFile, identityFile);
  write({ ...entry, target: { ...target, identityFile } });
  const binding = load()(address)!;
  chmodSync(state, 0o777);
  expect(() => verifySshProject(binding)).toThrow();
  chmodSync(state, 0o700);
  writeFileSync(identityFile, "");
  expect(() => verifySshProject(binding)).toThrow();
});

test.each(["identityFile", "knownHostsFile"] as const)(
  "%s cannot be guest-controlled or subject to credential cleanup",
  (name) => {
    const { state, workspace, entry, target, load, write } = fixture();
    const link = join(state, "link");
    symlinkSync(workspace, link);
    renameSync(target[name], join(workspace, "file"));
    for (const dir of [workspace, link]) {
      write({ ...entry, target: { ...target, [name]: join(dir, "file") } });
      expect(load).toThrow();
    }
    const runs = join(state, "run-credentials", "machine");
    mkdirSync(runs, { recursive: true });
    renameSync(join(workspace, "file"), join(runs, "file"));
    write({ ...entry, target: { ...target, [name]: join(runs, "file") } });
    expect(load).toThrow();
  },
);

test.each(["state-${HOME}", 'state-"quoted"', "state-\\path"])(
  "rejects an ambiguous OpenSSH snapshot parent %s before connecting",
  (name) => {
    const { write, entry, state, workspace } = fixture();
    write(entry);
    const nested = join(state, name);
    mkdirSync(nested);
    renameSync(join(state, "ssh-projects.json"), join(nested, "ssh-projects.json"));
    expect(() => readSshProjects(nested, workspace)).toThrow(/state directory/);
  },
);
