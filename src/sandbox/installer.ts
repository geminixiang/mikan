import { isRecord } from "../unknown-values.js";
import { workspaceLabel } from "./bridges.js";
import { startRelay } from "./github-attachment.js";
import type { ContainerMount } from "./types.js";

type Run = (args: string[]) => Promise<{ stdout: string }>;
const installerLabel = "mikan.installer";
const relayPort = 443;
interface InstallerOptions {
  run: Run;
  engine: string;
  image: string;
  token: string;
  network: string;
  owner: string;
  isolation: readonly string[];
  mounts: readonly ContainerMount[];
  workdir: string;
  host: string;
  lifetimeSeconds: number;
}
const commands = {
  npm: {
    argv: ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--fetch-retries=0"],
    cache: ["--cache", "/scratch/npm"],
    env: { NODE_EXTRA_CA_CERTS: "/scratch/relay.crt", npm_config_update_notifier: "false" },
  },
  uv: {
    argv: ["uv", "sync", "--locked", "--no-install-project", "--no-build", "--no-python-downloads"],
    cache: ["--no-cache", "--no-progress"],
    env: { SSL_CERT_FILE: "/scratch/bundle.crt", UV_HTTP_RETRIES: "0", UV_LINK_MODE: "copy" },
  },
} as const;
export function installCommand(manager: keyof typeof commands) {
  const { argv, cache, env } = commands[manager];
  return {
    argv: [...argv, ...cache],
    env: { HOME: "/scratch/home", TMPDIR: "/scratch/tmp", ...env },
  };
}
const prepare =
  "mkdir -p /scratch/home /scratch/tmp && cat /etc/ssl/certs/ca-certificates.crt /scratch/relay.crt > /scratch/bundle.crt";

function sameMounts(reported: unknown, mounts: readonly ContainerMount[]) {
  return (
    Array.isArray(reported) &&
    reported.length === mounts.length &&
    mounts.every((mount) =>
      reported.some(
        (entry: unknown) =>
          isRecord(entry) &&
          entry.Type === "bind" &&
          entry.Source === mount.source &&
          entry.Destination === mount.target &&
          entry.RW === !mount.readOnly,
      ),
    )
  );
}
async function verified(options: InstallerOptions, id: string) {
  const { stdout } = await options.run([
    "inspect",
    "-f",
    "{{.Image}}\t{{.HostConfig.NetworkMode}}\t{{json .Mounts}}",
    id,
  ]);
  const [image, network, mounts] = stdout.trim().split("\t");
  return (
    image === options.image &&
    network === options.network &&
    sameMounts(JSON.parse(mounts ?? "null"), options.mounts)
  );
}
export async function startInstaller(options: InstallerOptions) {
  const { run, engine, token, mounts } = options;
  const launched = await run([
    "run",
    "-d",
    "--name",
    `mikan-installer-${token}`,
    "--pull",
    "never",
    "--network",
    options.network,
    "--add-host",
    `${options.host}:127.0.0.1`,
    "--read-only",
    "--tmpfs",
    "/tmp",
    "--label",
    `${installerLabel}=${token}`,
    "--label",
    `${workspaceLabel}=${options.owner}`,
    ...options.isolation,
    ...mounts.flatMap((m) => ["-v", `${m.source}:${m.target}${m.readOnly ? ":ro" : ""}`]),
    "--workdir",
    options.workdir,
    "--entrypoint",
    "sleep",
    options.image,
    String(options.lifetimeSeconds),
  ]);
  const id = launched.stdout.trim();
  let removal: Promise<unknown> | undefined;
  const remove = async () => {
    await (removal ??= run(["rm", "-f", id]));
  };
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Invalid installer container ID");
  if (!(await verified(options, id).catch(() => false))) {
    await remove();
    throw Error("Unverified installer");
  }
  return {
    id,
    remove,
    async attach(path: string, signal: AbortSignal, failed: () => void) {
      await startRelay({ engine, instance: id, path, listen: relayPort, signal, failed });
      await run(["exec", id, "sh", "-c", prepare]);
    },
    async exec(argv: readonly string[], env: Record<string, string>) {
      const variables = Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]);
      const redirect = 'exec "$@" >/scratch/install.log 2>&1';
      try {
        await run(["exec", ...variables, id, "sh", "-c", redirect, "sh", ...argv]);
        return 0;
      } catch (error) {
        if (isRecord(error) && typeof error.code === "number") return error.code;
        throw error;
      }
    },
  };
}
export async function sweepInstallers(run: Run, owner: string) {
  let removed = 0;
  const listed = await run([
    "ps",
    "-aq",
    "--no-trunc",
    "--filter",
    `label=${installerLabel}`,
    "--filter",
    `label=${workspaceLabel}=${owner}`,
  ]).catch(() => ({ stdout: "" }));
  for (const id of listed.stdout.split("\n").map((line) => line.trim())) {
    if (!/^[a-f0-9]{64}$/.test(id)) continue;
    const format = `{{index .Config.Labels "${installerLabel}"}}\t{{index .Config.Labels "${workspaceLabel}"}}`;
    const labels = await run(["inspect", "-f", format, id]).catch(() => undefined);
    const [token, workspace] = labels?.stdout.trim().split("\t") ?? [];
    if (!token || workspace !== owner) continue;
    await run(["rm", "-f", id]);
    removed++;
  }
  return removed;
}
