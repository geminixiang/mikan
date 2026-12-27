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
async function cliRig(
  onTestFinished: (fn: () => void) => void,
  answer: (path: string) => { status: number; body: Buffer },
) {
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
  const send = async (request: { path: string }) => answer(request.path);
  const grant = { signal: life.signal, current: () => true, api: send, git: send };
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
  return {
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
}
test("real git and gh show actionable errors on stderr without host credentials", async ({
  onTestFinished,
}) => {
  const options = await cliRig(onTestFinished, () => ({
    status: 401,
    body: Buffer.from("private-error"),
  }));
  const guidance = { stderr: expect.stringContaining("Reconnect GitHub in your DM") };
  await expect.soft(run("gh", ["api", "user"], options)).rejects.toMatchObject(guidance);
  await expect(
    run("git", ["ls-remote", "https://github.com/acme/example.git"], options),
  ).rejects.toMatchObject(guidance);
});
test("real git and gh show what GitHub answered and never suggest signing in again for it", async ({
  onTestFinished,
}) => {
  const statuses: Record<string, number> = { missing: 404, refused: 403, down: 503 };
  statuses["/graphql"] = 403;
  const options = await cliRig(onTestFinished, (path) => ({
    status:
      Object.entries(statuses).find(
        ([name]) => path === name || path.includes(`/acme/${name}`),
      )?.[1] ?? 200,
    body: Buffer.alloc(0),
  }));
  const failed = (command: string, args: string[], cwd = options.cwd) =>
    run(command, args, { ...options, cwd }).then(
      () => Promise.reject(Error(`${command} ${args.join(" ")} succeeded`)),
      (error: { stderr: string; code: number }) => error,
    );
  const work = join(options.cwd, "work");
  await run("git", ["init", "-q", work], options);
  await run(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "fixture",
    ],
    { ...options, cwd: work },
  );
  const repo = (name: string) => `https://github.com/acme/${name}.git`;
  const missing = await failed("git", ["ls-remote", repo("missing")]);
  expect(missing.stderr).toContain("remote: GitHub could not find this (404): ");
  expect(missing.stderr).toMatch(/repository '.*' not found/);
  const pushed = await failed("git", ["push", repo("refused"), "HEAD:refs/heads/x"], work);
  expect(pushed.stderr).toContain("remote: GitHub refused this request (403). ");
  expect(pushed.stderr).toContain("error: 403");
  const down = await failed("git", ["ls-remote", repo("down")]);
  expect(down.stderr).toContain("remote: GitHub is not answering right now. Try again later.");
  expect(down.stderr).toContain("error: 503");
  const api = await failed("gh", ["api", "repos/acme/missing"]);
  expect(api.stderr.trim()).toMatch(/^gh: GitHub could not find this \(404\): .* \(HTTP 404\)$/);
  expect(api.code).toBe(1);
  const graphql = await failed("gh", [
    "api",
    "graphql",
    "-f",
    'query={repository(owner:"acme",name:"refused"){id}}',
  ]);
  expect(graphql.stderr).toContain("gh: GitHub refused this request (403). ");
  for (const { stderr } of [missing, pushed, down, api, graphql])
    expect(stderr).not.toMatch(/reconnect|pi-login|gh auth login|sign in|check whether the write/i);
});
