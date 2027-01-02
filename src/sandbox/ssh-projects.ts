import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fstatSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isIPv6 } from "node:net";
import { join, posix } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { parseDocument } from "yaml";
import {
  containsPhysicalDirectory,
  installationPathKey,
  parseJsonSchemaValue,
} from "../file-guards.js";
import { RUN_CREDENTIALS_DIR } from "../harness/execution-resolver.js";
import {
  safeStateFile,
  withReader,
  withReaderIfPresent,
} from "../infrastructure/directory-descriptor.js";

const strict = { additionalProperties: false };
const file = Type.String({ pattern: '^/[^"\\\\$\\x00-\\x1f\\x7f]+$' });
const Target = Type.Object(
  {
    host: Type.String(),
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
    user: Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$" }),
    identityFile: file,
    knownHostsFile: file,
    hostKeyAlias: Type.String({ pattern: "^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$" }),
  },
  strict,
);
const Binding = Type.Object(
  {
    office: Type.String({ pattern: "^D[A-Z0-9]+$" }),
    user: Type.String({ pattern: "^[UW][A-Z0-9]+$" }),
    installation: Type.String({ pattern: "^T[A-Z0-9]+$" }),
    cwd: Type.String({ pattern: "^/[^\\x00-\\x1f\\x7f]*$" }),
    target: Target,
  },
  strict,
);
const Projects = Type.Object({ projects: Type.Array(Binding) }, strict);

export interface SshProject extends Readonly<Static<typeof Binding>> {
  readonly id: string;
  readonly stateDir: string;
  readonly target: Readonly<Static<typeof Target>>;
}

function readConfig(fd: number) {
  const stat = fstatSync(fd);
  if (!safeStateFile(stat) || (stat.mode & 0o7777) !== 0o600)
    throw Error("Expected operator-owned ssh-projects.json with mode 0600");
  const message =
    "Invalid ssh-projects.json: check JSON syntax, required fields and duplicate keys";
  try {
    const text = new TextDecoder("utf8", { fatal: true }).decode(readFileSync(fd));
    const config = parseJsonSchemaValue(text, Projects, () => message);
    if (parseDocument(text, { schema: "json", uniqueKeys: true, logLevel: "silent" }).errors.length)
      throw Error(message);
    return config.projects;
  } catch {
    throw Error(message);
  }
}

function checkOperatorPath(path: string) {
  if (/\p{Surrogate}/u.test(path) || posix.normalize(path) !== path)
    throw Error("SSH files require canonical absolute paths without links");
  let dir = "/";
  for (const name of path.split("/").slice(1, -1)) {
    dir = join(dir, name);
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      (stat.mode & 0o022 && !(stat.mode & 0o1000))
    )
      throw Error("SSH file directory is not controlled by the operator");
  }
}

function checkPublicKey(pin: string) {
  try {
    execFileSync("ssh-keygen", ["-lf", "-"], {
      input: `${pin}\n`,
      stdio: ["pipe", "ignore", "ignore"],
      env: {},
    });
  } catch {
    throw Error("Malformed SSH host key or ssh-keygen unavailable");
  }
}

function readPin(target: SshProject["target"]) {
  checkOperatorPath(target.identityFile);
  checkOperatorPath(target.knownHostsFile);
  const identity = lstatSync(target.identityFile);
  if (!safeStateFile(identity, 0o077) || !(identity.mode & 0o400) || identity.size === 0)
    throw Error("SSH identity must be nonempty, private and operator-owned");
  const lines = withReader(target.knownHostsFile, (fd) => {
    if (!safeStateFile(fstatSync(fd))) throw Error("Unsafe SSH known_hosts file");
    return readFileSync(fd, "utf8")
      .split(/\r?\n/)
      .filter((line) => !/^[ \t]*(?:#|$)/.test(line));
  });
  const [alias, type, key] = lines[0]?.replace(/^[ \t]+/, "").split(/[ \t]+/) ?? [];
  if (
    lines.length !== 1 ||
    alias !== target.hostKeyAlias ||
    !type ||
    !key ||
    !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521))$/.test(type)
  )
    throw Error("Expected one literal SSH host key for hostKeyAlias");
  if (Buffer.from(key, "base64").toString("base64") !== key) throw Error("Malformed SSH host key");
  return `${type} ${key}`;
}

function revision(binding: Static<typeof Binding>, pin: string): string {
  const { office, user, installation, cwd, target } = binding;
  const fields = [
    "ssh-project-v1",
    office,
    user,
    installation,
    cwd,
    target.host,
    target.port,
    target.user,
    target.identityFile,
    target.knownHostsFile,
    target.hostKeyAlias,
    pin,
  ];
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function verifySshProject(project: SshProject) {
  const pin = readPin(project.target);
  if (revision(project, pin) !== project.id) throw Error("SSH project pin changed since startup");
  return `${project.target.hostKeyAlias} ${pin}`;
}

export function readSshProjects(stateDir: string, workspaceRoot: string) {
  const items = withReaderIfPresent(join(stateDir, "ssh-projects.json"), readConfig) ?? [];
  const pinRoot = items.length ? realpathSync.native(stateDir) : stateDir;
  if (items.length && !Value.Check(file, pinRoot))
    throw Error("SSH project state directory must be a literal OpenSSH path");
  const projects = new Map<string, SshProject>();
  const owners = new Set<string>();
  const accounts = new Map<string, SshProject>();
  const identities = new Set(items.map(({ target }) => installationPathKey(target.identityFile)));
  for (const item of items) {
    const { office, cwd, target } = item;
    if (projects.has(office)) throw Error("Duplicate DM in ssh-projects.json");
    if (
      /\p{Surrogate}/u.test(cwd) ||
      posix.normalize(cwd) !== cwd ||
      (!isIPv6(target.host) && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(target.host))
    )
      throw Error("Invalid SSH host or project folder");
    for (const path of [target.identityFile, target.knownHostsFile]) {
      if (
        containsPhysicalDirectory(realpathSync(workspaceRoot), path) ||
        containsPhysicalDirectory(join(stateDir, RUN_CREDENTIALS_DIR), path)
      )
        throw Error("SSH files must be outside the workspace and temporary credentials");
    }
    if (identities.has(installationPathKey(target.knownHostsFile)))
      throw Error("SSH identity cannot be used as a host pin");
    const pin = readPin(target);
    checkPublicKey(pin);
    const project = Object.freeze({
      ...item,
      id: revision(item, pin),
      stateDir: pinRoot,
      target: Object.freeze(target),
    });
    for (const machine of [[target.host.toLowerCase(), target.port], [pin]]) {
      const account = JSON.stringify([target.user, ...machine]);
      const other = accounts.get(account);
      if (other && (other.user !== item.user || other.installation !== item.installation))
        throw Error("Different Slack owners cannot share one SSH account");
      accounts.set(account, project);
    }
    projects.set(office, project);
    owners.add(item.installation + ":" + item.user);
  }
  const select = (address: { platform: string; conversationId: string }) =>
    address.platform === "slack" ? projects.get(address.conversationId) : undefined;
  return Object.assign(select, {
    hasOwner: (installation: string, user: string) => owners.has(installation + ":" + user),
  });
}
