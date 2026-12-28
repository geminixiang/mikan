import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const guest = String.raw`
import http.server
import os
import subprocess
import sys
import tempfile
import threading

class Describe(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        forbidden = ("authorization", "proxy-authorization", "cookie", "x-goog-api-key",
                     "transfer-encoding")
        if (self.headers.get("content-length", "0") != "0"
                or any(header in self.headers for header in forbidden)):
            self.send_error(400)
            return
        print(self.path, flush=True)
        reply = sys.stdin.buffer.read(4096)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)

project, location, repository = sys.argv[1:]
with tempfile.TemporaryDirectory() as home, http.server.HTTPServer(("127.0.0.1", 0), Describe) as server:
    threading.Thread(target=server.handle_request, daemon=True).start()
    result = subprocess.run(
        ["gcloud", "artifacts", "repositories", "describe", repository, "--project=" + project,
         "--location=" + location, "--format=json(name,format)", "--quiet"],
        env={"HOME": home, "PATH": os.environ["PATH"], "CLOUDSDK_CONFIG": home,
             "CLOUDSDK_CORE_DISABLE_USAGE_REPORTING": "true",
             "CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK": "true",
             "CLOUDSDK_AUTH_DISABLE_CREDENTIALS": "true",
             "CLOUDSDK_API_ENDPOINT_OVERRIDES_ARTIFACTREGISTRY":
                 "http://127.0.0.1:" + str(server.server_port) + "/"},
        cwd=home, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
    if result.returncode:
        sys.exit("gcloud describe failed")
    print(result.stdout)
`;

interface NativeGcloudOptions {
  image: string;
  name: string;
  read(name: string): Promise<string>;
}

export async function nativeGcloudDescribe({
  image,
  name,
  read,
}: NativeGcloudOptions): Promise<unknown> {
  const [, project, , location, , repository] = name.split("/");
  if (!project || !location || !repository) throw Error("Invalid fixture repository");
  const container = `mikan-e2e-gcloud-${randomUUID()}`;
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "--name",
      container,
      "-i",
      "--pull",
      "never",
      "--network",
      "none",
      "--entrypoint",
      "python3",
      image,
      "-c",
      guest,
      project,
      location,
      repository,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  child.stdin.on("error", () => child.kill());
  const closed = once(child, "close");
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  async function exchange() {
    let requestSeen = false;
    const lines: string[] = [];
    const output = createInterface({ input: child.stdout });
    try {
      for await (const line of output) {
        if (requestSeen) {
          lines.push(line);
          continue;
        }
        if (line !== `/v1/${name}?alt=json`) throw Error("Unexpected native gcloud request");
        requestSeen = true;
        child.stdin.end(await read(name));
      }
      return lines.join("\n");
    } finally {
      output.close();
    }
  }
  try {
    const [[code], output] = await Promise.all([closed, exchange()]);
    if (code !== 0) throw Error("Native gcloud describe failed");
    return JSON.parse(output);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) {
      child.kill("SIGKILL");
      await closed.catch(() => undefined);
      await promisify(execFile)("docker", ["rm", "-f", container], { timeout: 5000 }).catch(
        () => undefined,
      );
    }
  }
}
