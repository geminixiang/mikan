import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { test, expect } from "vitest";
import { githubGuestEnv } from "../sandbox/github-guest.js";
import { githubTunnel } from "../sandbox/github-tunnel.js";
import { openGithubComputer } from "../sandbox/github-computer.js";
const run = promisify(execFile);
function withoutPath(env: Record<string, string>) {
  const { PATH: _, ...rest } = env;
  const unused = new Set(["http.https://github.com/.proxy", "http.https://github.com/.sslCAInfo"]);
  return Object.fromEntries(
    Object.entries(rest).map(([key, value]) => [key, unused.has(value) ? "mikan.unused" : value]),
  );
}
test("a sandbox without OC explains a disabled GitHub push without contacting a remote", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "mikan-disabled-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: `${new URL("../../deploy/docker/", import.meta.url).pathname}:${process.env.PATH}`,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "mikan-disabled",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.mikan-disabled::.pushInsteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
  };
  await run("git", ["init", root], { env });
  await run(
    "git",
    [
      "-C",
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    ],
    { env },
  );
  await expect(
    run("git", ["-C", root, "push", "https://github.com/acme/fixture.git", "HEAD:main"], { env }),
  ).rejects.toMatchObject({ stderr: expect.stringContaining("Git push isn't enabled here.") });
});
test("real git and gh show actionable errors on stderr without host credentials", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "mikan-cli-"));
  const cert = join(root, "cert"),
    key = join(root, "key");
  const life = new AbortController();
  onTestFinished(() => {
    life.abort();
    rmSync(root, { recursive: true, force: true });
  });
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=github.com",
      "-addext",
      "subjectAltName=DNS:github.com,DNS:api.github.com",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const deny = async () => ({ status: 401, body: Buffer.from("private-error") });
  const grant = { signal: life.signal, current: () => true, api: deny, git: deny };
  const c = openGithubComputer({
    instance: "fixture",
    observe: async () => "fixture",
    owner: {
      signal: life.signal,
      current: () => true,
      linked: () => true,
      grant: async () => grant,
    },
  });
  const server = createServer(
    githubTunnel(c, { cert: readFileSync(cert), key: readFileSync(key) }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    server.close();
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("missing test port");
  const proxy = `http://127.0.0.1:${addr.port}`;
  const options = {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      HTTPS_PROXY: proxy,
      https_proxy: proxy,
      ...withoutPath(githubGuestEnv("", undefined)),
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSL_CAINFO: cert,
      SSL_CERT_FILE: cert,
      GH_TOKEN: "mikan-inert",
      GH_NO_UPDATE_NOTIFIER: "1",
    },
  };
  const guidance = { stderr: expect.stringContaining("Reconnect GitHub in your DM") };
  await expect.soft(run("gh", ["api", "user"], options)).rejects.toMatchObject(guidance);
  await expect(
    run("git", ["ls-remote", "https://github.com/acme/example.git"], options),
  ).rejects.toMatchObject(guidance);
});
