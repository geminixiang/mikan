import { fork, spawn, execFileSync, execFile } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import http from "node:http";
import { relay, relayConnections } from "./dist/sandbox/github-attachment.js";
import { tunnel } from "./tls.mjs";
const docker = ["--context", process.argv[2]];
function run(...args) {
  return execFileSync("docker", [...docker, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function container() {
  const id = run(
    "run",
    "-d",
    "--rm",
    "--pull=never",
    "--cidfile=cid",
    "--name",
    process.argv[3],
    "--network",
    "none",
    "--tmpfs",
    "/root",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--log-driver",
    "none",
    "--entrypoint=/bin/sleep",
    process.argv[4],
    "infinity",
  );
  for (const name of ["private", "public"]) run("cp", name + ".crt", id + ":/tmp/" + name + ".crt");
  run(
    "exec",
    id,
    "sh",
    "-ec",
    "cat /etc/ssl/certs/ca-certificates.crt /tmp/private.crt /tmp/public.crt >/tmp/bundle",
  );
  return id;
}
async function guest(id, args) {
  const env = ["env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin:/opt/uv/bin", "HOME=/root"];
  const result = await promisify(execFile)(
    "docker",
    [...docker, "exec", id, "timeout", "30", ...env, ...args],
    { timeout: 35000 },
  );
  return result.stdout;
}
export async function start(handle, metrics) {
  const id = container();
  const socket = import.meta.dirname + "/s";
  const server = http.createServer((_, res) => res.writeHead(403).end());
  tunnel(server, handle, metrics);
  server.listen(socket);
  await once(server, "listening");
  const external = fork("./public.mjs", [id, process.argv[2]], { silent: true });
  const receive = async () =>
    (await once(external, "message", { signal: AbortSignal.timeout(6000) }))[0];
  const child = spawn("docker", [...docker, "exec", "-i", id, "node", "-e", relay(64, 18444)], {
    stdio: "pipe",
  });
  const links = relayConnections(socket, (b) => child.stdin.write(b));
  child.stdout.on("data", (b) => links.receive(b));
  child.stdin.on("drain", links.drained);
  child.stdin.on("error", () => {});
  function stop() {
    if (external.connected) external.send("stop");
    links.close();
    child.stdin.end();
    server.closeAllConnections();
    server.close();
  }
  try {
    const [pub, [notice]] = await Promise.all([
      receive(),
      once(child.stderr, "data", { signal: AbortSignal.timeout(6000) }),
    ]);
    if (!pub.ready || !notice.toString().includes("mikan-relay-ready")) throw Error();
    return {
      stop,
      cmd: (args) => guest(id, args),
      stats() {
        const pending = receive();
        external.send("stats");
        return pending;
      },
    };
  } catch (e) {
    stop();
    throw e;
  }
}
