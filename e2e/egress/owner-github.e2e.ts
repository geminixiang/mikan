import { execFile, execFileSync, fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { once } from "node:events";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { githubComputerBindings } from "../../src/vault/github-computer-bindings.js";
import { githubTunnel } from "../../src/sandbox/github-tunnel.js";
import { openGithubComputer } from "../../src/sandbox/github-computer.js";
import {
  prepareOpenConnector,
  forwardComputerGithub,
} from "../../src/vault/connector-binding/transport.js";
import { fixtureJournalFiles } from "../../src/test/fixtures/open-connector/dispatch.js";
const run = promisify(execFile);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("two DM computers use distinct scoped issuances for actual git pushes and PR creation", async ({
  onTestFinished,
}) => {
  const checkout = process.env.MIKAN_TEST_GITHUB_OC_CHECKOUT;
  if (!checkout) throw Error("Set MIKAN_TEST_GITHUB_OC_CHECKOUT to the patched test checkout");
  expect(
    execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  ).toBe("489920090176d31e403efeab188b4a710ef897dd");
  const root = mkdtempSync(join(tmpdir(), "mikan-two-owner-"));
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GH_TOKEN: "mikan-inert",
    GH_NO_UPDATE_NOTIFIER: "1",
  };
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "catalog"));
  for (const service of ["github", "gitlab"])
    copyFileSync(
      join(checkout, `catalog/apps/${service}.json`),
      join(root, `catalog/${service}.json`),
    );
  const ca = join(root, "cert"),
    key = join(root, "key");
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
      "subjectAltName=IP:127.0.0.1,DNS:github.com,DNS:api.github.com",
      "-out",
      ca,
      "-keyout",
      key,
    ],
    { stdio: "ignore" },
  );
  const child = fork(
    new URL("../../src/test/fixtures/open-connector/github-issuer.mjs", import.meta.url),
    [checkout, root],
    {
      env: { PATH: process.env.PATH, HOME: root },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      execArgv: [],
    },
  );
  const closed = once(child, "close");
  onTestFinished(async () => {
    child.kill("SIGTERM");
    await closed;
  });
  let diagnostics = "";
  child.stderr?.on("data", (b) => (diagnostics += b.toString()));
  const [{ port }] = await Promise.race([
    once(child, "message"),
    closed.then(() => {
      throw Error("fixture issuer stopped: " + diagnostics.replace(/oct_\S+/g, "[redacted]"));
    }),
  ]);
  const origin = `http://127.0.0.1:${port}`;
  const owners: {
    user: string;
    connection: Parameters<typeof forwardComputerGithub>[0]["connection"];
  }[] = [];
  for (const [i, user] of ["alice", "bob", "bob"].entries()) {
    const scope = "p2:" + String(i === 2 ? 1 : i + 1).repeat(64);
    const res = await fetch(origin + "/v1/connections/github/connect/api-key", {
      method: "POST",
      headers: { authorization: "Bearer fixture-admin", "content-type": "application/json" },
      body: JSON.stringify({ scope, apiKey: "fixture-" + user }),
    });
    expect(res.status).toBe(200);
    const { data } = (await res.json()) as {
      data: { id: string; providerAccountId: string; alias: string };
    };
    owners.push({
      user,
      connection: {
        scope,
        id: data.id,
        principal: data.providerAccountId,
        alias: data.alias,
        service: "github",
      },
    });
  }
  let hold: ((token: string) => Promise<void>) | undefined;
  let losePush = false;
  const deployment = await prepareOpenConnector({
    fetch: async (target, init) => {
      const req = new Request(target, init);
      const path = new URL(req.url).pathname;
      const reply = await fetch(req);
      if (hold && path === "/v1/proxy/github" && reply.ok)
        await hold(req.headers.get("authorization")!);
      if (losePush && path.endsWith("/git-receive-pack") && reply.ok) {
        losePush = false;
        await reply.arrayBuffer();
        throw Error("synthetic response loss");
      }
      return reply;
    },
    endpoint: origin + "/mcp",
    adminToken: "fixture-admin",
    issuerIdentity: "local-patched",
    journalFiles: fixtureJournalFiles(),
    ownsStoredConnection: (r) =>
      owners.some(
        (o) =>
          o.connection.id === r.id &&
          o.connection.scope === r.scope &&
          o.connection.principal === r.principal &&
          o.connection.alias === r.alias &&
          r.service === "github",
      ),
  });
  expect(deployment.githubSmartHttp).toBe(true);
  const audit = async () => {
    const event = once(child, "message");
    child.send("effects");
    return (await event)[0] as { calls: number; effects: string[][] };
  };
  for (const mode of ["forget", "idle"]) {
    const binding = owners[0]!.connection;
    const projection = {};
    let revoke!: () => Promise<void>;
    const entered = deferred<string>(),
      release = deferred<void>();
    const controller = new AbortController();
    const bindings = githubComputerBindings({
      deployment,
      admission: (p) =>
        p === projection
          ? {
              person: { platform: "fixture", user: "alice", installation: "fixture" },
              office: "dm",
              verify: async () => true,
            }
          : undefined,
      read: () => ({ scope: "alice-office", version: "one", connection: binding }),
      verifyConnection: async () => true,
      track: (_scope, lease) => {
        revoke = lease.revoke;
        return () => {};
      },
    });
    const computer = openGithubComputer({
      instance: "fixture",
      generation: controller.signal,
      observe: async () => "fixture",
      owner: bindings.ownerFor(projection)!,
    });
    hold = async (token) => {
      entered.resolve(token);
      await release.promise;
    };
    const pending = computer.dispatch({
      connect: "api.github.com:443",
      sni: "api.github.com",
      authority: "api.github.com",
      method: "GET",
      path: "/user",
      body: Buffer.alloc(0),
    });
    try {
      const auth = await entered.promise;
      const call = (path: string, method: string, id: string, body?: object) =>
        fetch(origin + path, {
          method,
          headers: {
            authorization: auth,
            "content-type": "application/json",
            "x-oo-connector-app-id": id,
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      const count = (await audit()).calls;
      const selected = await call("/v1/proxy/github", "POST", binding.id, {
        endpoint: "/user",
        method: "GET",
      });
      expect(selected.status).toBe(200);
      expect((await audit()).calls).toBe(count + 1);
      const other = owners[2]!.connection;
      expect(other.scope).toBe(binding.scope);
      expect(other.id).not.toBe(binding.id);
      for (const [path, id, body, status] of [
        ["/v1/proxy/github", other.id, { endpoint: "/user", method: "GET" }, 403],
        ["/v1/proxy/gitlab", binding.id, { endpoint: "/user", method: "GET" }, 403],
        [
          "/v1/actions/github.get_repository",
          binding.id,
          { input: { owner: "acme", repo: "alice" } },
          400,
        ],
        ["/v1/connections/github/connect/api-key", binding.id, { apiKey: "fixture-alice" }, 401],
      ] as const) {
        const denied = await call(path, "POST", id, body);
        expect(denied.status, path).toBe(status);
        if (path.startsWith("/v1/actions/"))
          expect(await denied.json()).toMatchObject({
            success: false,
            errorCode: "action_blocked",
          });
      }
      expect((await audit()).calls).toBe(count + 1);
      if (mode === "forget") await revoke();
      else await computer.retire();
      const inventory = await fetch(origin + "/api/runtime-tokens", {
        headers: { authorization: "Bearer fixture-admin" },
      });
      expect(await inventory.json()).toEqual([]);
      expect(
        (await call("/v1/proxy/github", "POST", binding.id, { endpoint: "/user", method: "GET" }))
          .status,
      ).toBe(401);
      expect((await audit()).calls).toBe(count + 1);
    } finally {
      release.resolve();
      hold = undefined;
      await pending;
      controller.abort();
      bindings.close();
    }
  }
  for (const { user, connection } of owners.slice(0, 2)) {
    const life = new AbortController(),
      generation = new AbortController();
    const current = () => !life.signal.aborted;
    type Forward = Parameters<typeof forwardComputerGithub>[0];
    const forward = (route: Forward["route"]) => (request: Forward["request"]) =>
      forwardComputerGithub({
        deployment,
        connection,
        current,
        request,
        route,
        verify: async () => {
          const reply = await fetch(
            origin + "/v1/connections/by-id/" + encodeURIComponent(connection.id),
            { headers: { authorization: "Bearer fixture-admin" }, redirect: "error" },
          );
          if (!reply.ok) return false;
          const { data } = (await reply.json()) as { data?: Record<string, unknown> };
          return (
            data?.scope === connection.scope &&
            data.id === connection.id &&
            data.service === "github" &&
            data.alias === connection.alias &&
            data.providerAccountId === connection.principal
          );
        },
      });
    const grant = { current, signal: life.signal, git: forward("git"), api: forward("api") };
    const computer = openGithubComputer({
      instance: user,
      observe: async () => user,
      generation: generation.signal,
      owner: { signal: generation.signal, current: () => true, grant: async () => grant },
    });
    const relay = createServer(
      githubTunnel(computer, { cert: readFileSync(ca), key: readFileSync(key) }),
    );
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    onTestFinished(() => {
      generation.abort();
      relay.close();
    });
    const proxy = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
    const options = {
      cwd: root,
      env: {
        ...env,
        HTTPS_PROXY: proxy,
        https_proxy: proxy,
        GIT_SSL_CAINFO: ca,
        SSL_CERT_FILE: ca,
      },
    };
    const bare = join(root, "acme", user + ".git"),
      writer = join(root, user);
    await run("git", ["init", "--bare", "-b", "main", bare], options);
    await run("git", ["--git-dir", bare, "config", "http.receivepack", "true"], options);
    await run("git", ["init", "-b", "main", writer], options);
    await run(
      "git",
      [
        "-C",
        writer,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "fixture",
      ],
      options,
    );
    await run(
      "git",
      ["-C", writer, "push", `https://github.com/acme/${user}.git`, "HEAD:refs/heads/main"],
      options,
    );
    expect((await run("git", ["--git-dir", bare, "rev-parse", "main"], options)).stdout).toBe(
      (await run("git", ["-C", writer, "rev-parse", "HEAD"], options)).stdout,
    );
    if (user === "alice") {
      losePush = true;
      await run(
        "git",
        [
          "-C",
          writer,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.com",
          "commit",
          "--allow-empty",
          "-m",
          "lost acknowledgement",
        ],
        options,
      );
      await expect(
        run(
          "git",
          ["-C", writer, "push", `https://github.com/acme/${user}.git`, "HEAD:refs/heads/main"],
          options,
        ),
      ).rejects.toMatchObject({ stderr: expect.stringMatching(/check GitHub before retrying/i) });
      expect((await run("git", ["--git-dir", bare, "rev-parse", "main"], options)).stdout).toBe(
        (await run("git", ["-C", writer, "rev-parse", "HEAD"], options)).stdout,
      );
    }
    const pr = await run(
      "gh",
      [
        "api",
        "--method",
        "POST",
        `repos/acme/${user}/pulls`,
        "-f",
        "title=fixture",
        "-f",
        "head=main",
        "-f",
        "base=base",
      ],
      options,
    );
    expect(JSON.parse(pr.stdout).user.login).toBe(user);
    const graph = await run("gh", ["api", "graphql", "-f", "query={viewer{login}}"], options);
    expect(JSON.parse(graph.stdout).data.viewer.login).toBe(user);
    for (const [path, hint] of [
      ["redirect-fixture", "Redirect refused"],
      ["limit-fixture", "smaller"],
    ])
      await expect(run("gh", ["api", path!], options)).rejects.toMatchObject({
        stderr: expect.stringContaining(hint!),
      });
    if (user === "alice")
      await expect(run("gh", ["api", "expired-fixture"], options)).rejects.toMatchObject({
        stderr: expect.stringContaining("Reconnect GitHub in your DM."),
      });
    else life.abort();
    await expect(run("gh", ["api", "user"], options)).rejects.toMatchObject({
      stderr: expect.stringContaining("Reconnect GitHub in your DM."),
    });
  }
  const pending = once(child, "message");
  child.send("effects");
  const [{ effects }] = await pending;
  expect(effects).toEqual([
    ["push", "alice", "/acme/alice.git/git-receive-pack"],
    ...["alice", "bob"].flatMap((u) => [
      ["push", u, `/acme/${u}.git/git-receive-pack`],
      ["pr", u, `/repos/acme/${u}/pulls`],
    ]),
  ]);
}, 30000);
