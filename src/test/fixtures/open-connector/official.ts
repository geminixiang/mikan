import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
const digests = new Map([
  ["darwin-arm64", "c9d4d4e4fb0ccf7dc95516bd0b7e3356ef2c1028dcf587b4eb072aac1396885c"],
  ["darwin-x64", "5fa46273e566fc06be36381bdb056f4fa42a2f7c42c1bdc51cebdda64c9825c9"],
  ["linux-arm64", "5d83e8aa84a9c9ef96a43568001c70f0663bd0f253f30904adb1cf6157f04444"],
  ["linux-x64", "a90507a98ccdc08be458bc0904f11397daeda339e5841cc8058d852b0175bb41"],
]);
export async function officialIssuer(
  binary: string,
  ca?: string,
  mode: "runtime_token" | "oauth" | "mixed" = "mixed",
) {
  if (
    createHash("sha256").update(readFileSync(binary)).digest("hex") !==
    digests.get(`${process.platform}-${process.arch}`)
  )
    throw Error("Expected official OC v1.11.0 binary");
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = (reserve.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reserve.close(() => resolve()));
  if (port === 3737) throw Error("Reserved trial port");
  const dir = mkdtempSync(join(tmpdir(), "mikan-official-")),
    origin = `http://127.0.0.1:${port}`,
    adminToken = randomBytes(32).toString("hex");
  const child = spawn(binary, [], {
    cwd: dir,
    env: {
      HOME: dir,
      HOST: "127.0.0.1",
      PORT: String(port),
      OOMOL_CONNECT_ORIGIN: origin,
      OOMOL_CONNECT_DATA_DIR: dir,
      OOMOL_CONNECT_ADMIN_TOKEN: adminToken,
      OOMOL_CONNECT_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      OOMOL_CONNECT_OAUTH_AUTH_MODE: mode,
      OOMOL_CONNECT_OAUTH_ENABLED: "true",
      OOMOL_CONNECT_OAUTH_ALLOW_DCR: "false",
      OOMOL_CONNECT_OAUTH_ALLOW_CIMD: "false",
      OOMOL_CONNECT_ALLOW_PRIVATE_NETWORK: ca ? "true" : "false",
      NODE_EXTRA_CA_CERTS: ca,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  async function close() {
    child.kill("SIGTERM");
    try {
      await closed;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Official issuer startup timeout")), 20000);
      let tail = "";
      const sink = (b: Buffer) => {
        tail = (tail + b.toString()).slice(-1024);
        if (tail.includes("connect server listening")) {
          clearTimeout(timer);
          resolve();
        }
      };
      child.stdout.on("data", sink);
      child.stderr.on("data", sink);
      child.once("close", () => {
        clearTimeout(timer);
        reject(Error("Official issuer closed"));
      });
      child.once("error", reject);
    });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    issuerIdentity: dir,
    origin,
    endpoint: origin + "/mcp",
    adminToken,
    close,
    request: (path: string, method = "GET", body?: object, token = adminToken) =>
      fetch(origin + path, {
        method,
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          Accept: "application/json, text/event-stream",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
  };
}
