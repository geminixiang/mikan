import { execFile, execFileSync, fork } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, copyFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { isRecord } from "../../src/unknown-values.js";
import { githubComputerBindings } from "../../src/vault/github-computer-bindings.js";
import { githubEgressInstallation } from "../../src/sandbox/github-installation.js";
import { DockerContainerManager } from "../../src/sandbox/provisioner.js";
import { ActorExecutionResolver } from "../../src/sandbox/workspace-launch.js";
import { withAdmittedProjection } from "../../src/test/fixtures/admitted-projection.js";
import { TEST_CONTEXT } from "../../src/test/tool-api.js";
import { createWorkspace } from "../../src/test/workspace-fixture.js";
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
  let repositoryGrants = false;
  let losePush = false;
  const deployment = await prepareOpenConnector({
    fetch: async (target, init) => {
      const req = new Request(target, init);
      const path = new URL(req.url).pathname;
      const reply = await fetch(req);
      if (path === "/openapi.json") {
        const spec = await reply.clone().json();
        if (!isRecord(spec) || !isRecord(spec.paths)) throw Error("Missing OC paths");
        repositoryGrants = Object.hasOwn(
          spec.paths,
          "/v1/git/{service}/{connectionId}/{repository}/info/refs",
        );
      }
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
      verifyConnection: async (connection) =>
        connection.id === binding.id && connection.scope === binding.scope,
      track: (_scope, lease) => {
        revoke = lease.revoke;
        return () => {};
      },
    });
    expect(bindings.ownerFor({ channel: "shared" })).toBeUndefined();
    expect(bindings.ownerFor({ person: "bob", office: "dm" })).toBeUndefined();
    const computer = openGithubComputer({
      instance: "fixture",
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
      computer.close();
      await bindings.close();
    }
  }
  for (const { user, connection } of owners.slice(0, 2)) {
    let projection: object | undefined;
    let connected = false;
    const address = {
      platform: "slack",
      conversationId: `D${randomUUID().replaceAll("-", "").toUpperCase()}`,
    } as const;
    const base = mkdtempSync(join(homedir(), ".mikan-guest-"));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    const workspace = createWorkspace({ root: join(base, "work"), stateDir: join(base, "state") });
    let lease: { revoke(): Promise<void> } | undefined;
    const bindings = githubComputerBindings({
      deployment,
      admission: (p) =>
        p === projection
          ? {
              person: { platform: "fixture", user, installation: "fixture" },
              office: user,
              verify: async () => true,
            }
          : undefined,
      read: () => (connected ? { scope: user, version: "one", connection } : undefined),
      track: (_scope, entry) => {
        lease = entry;
        return () => {
          lease = undefined;
        };
      },
      verifyConnection: async (selected) => {
        const reply = await fetch(
          origin + "/v1/connections/by-id/" + encodeURIComponent(selected.id),
          { headers: { authorization: "Bearer fixture-admin" }, redirect: "error" },
        );
        if (!reply.ok) return false;
        const { data } = (await reply.json()) as { data?: Record<string, unknown> };
        return (
          data?.scope === selected.scope &&
          data.id === selected.id &&
          data.service === "github" &&
          data.alias === selected.alias &&
          data.providerAccountId === selected.principal
        );
      },
    });
    expect(bindings.ownerFor({ channel: "shared" })).toBeUndefined();
    const manager = new DockerContainerManager(
      process.env.MIKAN_TEST_SANDBOX_IMAGE ?? "mikan-sandbox:local-arm64",
      {
        engine: "docker",
        githubEgress: githubEgressInstallation(bindings.ownerFor),
        execFileImpl: (engine, args) => {
          if (args[0] === "pull") throw Error("Load the fixture image locally before running");
          if (args[0] === "run") return run(engine, ["run", "--pull=never", ...args.slice(1)]);
          if (args[0] === "network" && args[1] === "create")
            return run(engine, ["network", "create", "--internal", ...args.slice(2)]);
          return run(engine, args);
        },
      },
    );
    let office: string | undefined;
    onTestFinished(async () => {
      await bindings.close();
      if (office) await manager.remove(office);
    });
    await withAdmittedProjection(workspace, address, async (admitted) => {
      projection = admitted;
      office = await new ActorExecutionResolver(manager).prepare({ address, projection: admitted });
      const container = DockerContainerManager.containerName(office);
      const instance = async () =>
        (await run("docker", ["inspect", "--format", "{{.Id}}", container])).stdout.trim();
      const started = await instance();
      const execution = new ActorExecutionResolver(manager).session(address, manager);
      await execution.resolveForRun(admitted);
      const guest = async (cmd: string, args: string[], cwd = "/tmp") => {
        let stdout = "",
          stderr = "";
        const result = await execution.env()!.exec(
          [cmd, ...args],
          {
            cwd,
            onOutput: (text, _, info) => {
              if (info.stream === "stdout") stdout += text;
              else stderr += text;
            },
          },
          TEST_CONTEXT,
        );
        if (!result.ok) throw result.error;
        if (result.value.exitCode) throw Object.assign(Error(`${cmd} failed`), { stdout, stderr });
        return { stdout, stderr };
      };
      const commandEnv = async () =>
        (
          await guest("sh", [
            "-ec",
            "command -v gh; env | grep -E '^(PATH|GIT_CONFIG_[^=]*)=' | sort",
          ])
        ).stdout;
      const unboundCalls = (await audit()).calls;
      const nativeEnv = await commandEnv();
      expect(nativeEnv).not.toContain("/usr/local/lib/mikan");
      expect((await audit()).calls).toBe(unboundCalls);
      connected = true;
      execution.endRun();
      await execution.resolveForRun(admitted);
      expect(await commandEnv()).toContain("/usr/local/lib/mikan/gh\n");
      const options = { env, cwd: root };
      const bare = join(root, "acme", user + ".git"),
        writer = "/tmp/writer";
      await run("git", ["init", "--bare", "-b", "main", bare], options);
      await run("git", ["--git-dir", bare, "config", "http.receivepack", "true"], options);
      await guest("git", ["init", "-b", "main", writer]);
      await guest("git", ["-C", writer, "config", "user.name", "gliaclaw"]);
      await guest("git", ["-C", writer, "config", "user.email", "claw@example.com"]);
      await guest("git", ["-C", writer, "commit", "--allow-empty", "-m", "fixture"]);
      await guest("git", [
        "-C",
        writer,
        "push",
        `https://github.com/acme/${user}.git`,
        "HEAD:refs/heads/main",
      ]);
      expect((await run("git", ["--git-dir", bare, "rev-parse", "main"], options)).stdout).toBe(
        (await guest("git", ["-C", writer, "rev-parse", "HEAD"])).stdout,
      );
      if (user === "alice") {
        losePush = true;
        await guest("git", ["-C", writer, "commit", "--allow-empty", "-m", "lost acknowledgement"]);
        await expect(
          guest("git", [
            "-C",
            writer,
            "push",
            `https://github.com/acme/${user}.git`,
            "HEAD:refs/heads/main",
          ]),
        ).rejects.toMatchObject({ stderr: expect.stringMatching(/check GitHub before retrying/i) });
        expect((await run("git", ["--git-dir", bare, "rev-parse", "main"], options)).stdout).toBe(
          (await guest("git", ["-C", writer, "rev-parse", "HEAD"])).stdout,
        );
      }
      const author = `${user} <${user === "alice" ? 101 : 102}+${user}@users.noreply.github.com>`;
      expect(
        (
          await run("git", ["--git-dir", bare, "log", "-1", "--format=%an <%ae>", "main"], options)
        ).stdout.trim(),
      ).toBe(author);
      await guest(
        "sh",
        ["-ec", "printf 'oct_x\\n' > large; head -c 8999994 /dev/urandom >> large"],
        writer,
      );
      const digest = (await guest("sha256sum", ["large"], writer)).stdout;
      expect(digest).toMatch(/^[a-f0-9]{64}  large/);
      await guest("git", ["-C", writer, "add", "large"]);
      await guest("git", ["-C", writer, "commit", "-m", "large"]);
      await guest("git", [
        "-C",
        writer,
        "push",
        `https://github.com/acme/${user}.git`,
        "HEAD:main",
      ]);
      const foreign = user === "alice" ? "bob" : "alice";
      const effectsBefore = (await audit()).effects;
      await expect(
        guest("git", ["-C", writer, "push", `https://github.com/acme/${foreign}.git`, "HEAD:main"]),
      ).rejects.toMatchObject({
        stderr: expect.stringContaining("remote: GitHub refused this request (403). "),
      });
      expect((await audit()).effects).toEqual(effectsBefore);
      const clone = "/tmp/clone";
      await guest("git", ["clone", `https://github.com/acme/${user}.git`, clone]);
      expect((await guest("git", ["-C", clone, "rev-parse", "HEAD"])).stdout).toBe(
        (await guest("git", ["-C", writer, "rev-parse", "HEAD"])).stdout,
      );
      await guest(
        "sh",
        ["-c", "for i in $(seq 60); do git commit -q --allow-empty -m local-$i; done"],
        clone,
      );
      await guest("git", ["-C", writer, "commit", "--allow-empty", "-m", "newer"]);
      await guest("git", [
        "-C",
        writer,
        "push",
        `https://github.com/acme/${user}.git`,
        "HEAD:main",
      ]);
      await guest("git", [
        "-C",
        clone,
        "remote",
        "set-url",
        "origin",
        `git@github.com:acme/${user}.git`,
      ]);
      await guest("git", ["-C", clone, "fetch", "origin"]);
      await guest("git", [
        "-C",
        clone,
        "remote",
        "set-url",
        "origin",
        `https://github.com/acme/${user}.git`,
      ]);
      expect((await guest("git", ["-C", clone, "rev-parse", "origin/main"])).stdout).toBe(
        (await guest("git", ["-C", writer, "rev-parse", "HEAD"])).stdout,
      );
      expect((await guest("sha256sum", ["large"], clone)).stdout).toBe(digest);
      const pattern =
        "fixture-(alice|bob|admin)|oct_[A-Za-z0-9_-]{8,}|PRIVATE KEY-----([[:space:]]|$)";
      const leaked = await guest("sh", [
        "-ec",
        `export LC_ALL=C
probe=$(mktemp -d)
trap 'rm -rf "$probe"' EXIT
printf 'x\\000oct_-${"A".repeat(42)}\\000' > "$probe/hyphen"
printf 'x\\000oct__${"B".repeat(42)}\\000' > "$probe/underscore"
printf 'x\\000PRIVATE KEY-----\\000y' > "$probe/key"
for sample in "$probe"/*; do grep -azqE '${pattern}' "$sample"; done
rm -rf "$probe"
for path in /root /tmp /workspace /shared /etc/mikan /usr/local/lib/mikan /proc/[0-9]*/environ; do
  test -e "$path" || continue
  grep -azrlE '${pattern}' "$path" 2>/dev/null || test "$?" = 1 || ! test -e "$path" || exit 2
done`,
      ]);
      expect(leaked.stdout).toBe("");
      const pr = await guest(
        "gh",
        [
          "pr",
          "create",
          "--repo",
          `acme/${user}`,
          "--head",
          "main",
          "--base",
          "base",
          "--title",
          "fixture",
          "--body",
          "fixture",
        ],
        clone,
      );
      expect(pr.stdout.trim()).toBe(`https://github.com/acme/${user}/pull/7`);
      const graph = await guest("gh", ["api", "graphql", "-f", "query={viewer{login}}"]);
      expect(JSON.parse(graph.stdout).data.viewer.login).toBe(user);
      await expect(guest("gh", ["api", "limit-fixture"])).rejects.toMatchObject({
        stderr: expect.stringContaining("smaller"),
      });
      if (user === "alice") {
        const sh = (command: string, cwd = "/tmp") => guest("sh", ["-ec", command], cwd);
        await run("git", ["--git-dir", bare, "config", "uploadpack.allowFilter", "true"], options);
        const url = `https://github.com/acme/${user}`;
        if (repositoryGrants) {
          const before = (await audit()).calls;
          await expect(
            sh(`git clone -q https://github.com/acme/old-${user} moved`),
          ).rejects.toThrow();
          expect((await audit()).calls).toBe(before + 1);
        }
        for (const [name, command, expected] of [
          [
            "renamed",
            repositoryGrants
              ? `git clone -q ${url} moved && git -C moved rev-parse HEAD`
              : `git clone -q https://github.com/acme/old-${user} moved && git -C moved rev-parse HEAD`,
            "head",
          ],
          [
            "renamed push",
            "cd moved && git push -q origin HEAD:refs/heads/moved && git push -q origin --delete moved && echo ok",
            "ok",
          ],
          [
            "clone without .git",
            `git clone -q ${url} plain && git -C plain rev-parse HEAD`,
            "head",
          ],
          ["ls-remote", `git ls-remote ${url} refs/heads/main | cut -f1`, "head"],
          [
            "shallow",
            `git clone -q --depth 1 ${url} thin && git -C thin rev-list --count HEAD`,
            "1",
          ],
          ["unshallow", "git -C thin fetch -q --unshallow && git -C thin rev-parse HEAD", "head"],
          [
            "partial",
            `git clone -q --filter=blob:none ${url} part && git -C part rev-parse HEAD`,
            "head",
          ],
          [
            "push a branch and a tag",
            "cd plain && git checkout -q -b topic && git commit -q --allow-empty -m topic && git tag -a v1 -m v1 && git push -q origin topic v1 && git ls-remote origin | grep -c -E 'refs/(heads/topic|tags/v1)$'",
            "2",
          ],
          [
            "force push",
            'cd plain && git commit -q --amend --allow-empty -m amended && ! git push -q origin topic 2>/dev/null && git push -q --force-with-lease origin topic && test "$(git ls-remote origin refs/heads/topic | cut -f1)" = "$(git rev-parse HEAD)" && echo ok',
            "ok",
          ],
          ["pull", "cd thin && git pull -q origin topic && git log -1 --format=%s", "amended"],
          [
            "delete a branch",
            "cd plain && git push -q origin --delete topic && git ls-remote origin refs/heads/topic | wc -l | tr -d ' '",
            "0",
          ],
          [
            "submodule",
            `git init -q parent && cd parent && git submodule --quiet add ${url} child && git commit -q -m add && cd .. && git -c protocol.file.allow=always clone -q --recurse-submodules ./parent nested && git -C nested/child rev-parse HEAD`,
            "head",
          ],
        ] as const) {
          const head = (await guest("git", ["-C", writer, "rev-parse", "HEAD"])).stdout.trim();
          expect.soft(await sh(command).catch((error) => error), name).toMatchObject({
            stdout: `${expected === "head" ? head : expected}\n`,
          });
        }
        const parallel = await sh(`pids=""
for i in 1 2 3 4 5 6 7 8; do
  git clone -q ${url} "many$i" 2>"many$i.err" &
  pids="$pids $!"
done
i=0
for pid in $pids; do
  i=$((i+1))
  if wait "$pid"; then git -C "many$i" rev-parse HEAD; else echo "clone $i failed: $?: $(cat "many$i.err")"; fi
done`);
        const expectedHead = (
          await guest("git", ["-C", writer, "rev-parse", "HEAD"])
        ).stdout.trim();
        expect(parallel.stdout.trim().split("\n"), "parallel clone exit status and HEAD").toEqual(
          Array(8).fill(expectedHead),
        );
        const later = "GitHub is not answering right now. Try again later.";
        for (const [name, command, expected] of [
          [
            "a repository GitHub cannot find",
            "git ls-remote https://github.com/acme/missing",
            "remote: GitHub could not find this (404): ",
          ],
          ["GitHub unavailable", "git ls-remote https://github.com/acme/down", `remote: ${later}`],
          ["gh while GitHub is unavailable", "gh api fixture/down", `gh: ${later} (HTTP 503)`],
        ] as const) {
          const refusal: { stderr: string } = await sh(command).then(
            () => ({ stderr: "succeeded" }),
            (error) => error,
          );
          expect.soft(refusal.stderr, name).toContain(expected);
          expect.soft(refusal.stderr, name).not.toMatch(/reconnect|pi-login|sign in/i);
        }
        expect((await sh(`git ls-remote ${url} refs/heads/main | cut -f1`)).stdout.trim()).toBe(
          expectedHead,
        );
        for (const [name, command, expected] of [
          ["pages", "gh api --paginate fixture/list --jq '.[].page' | tr '\\n' ' '", "1 2 3 "],
          [
            "diff",
            "gh api -H 'Accept: application/vnd.github.v3.diff' fixture/diff",
            "diff --git a b",
          ],
          [
            "no storage address in headers",
            "gh api -i fixture/log | grep -c -i -E 'location|sig=|private' || true",
            "0\n",
          ],
          ["log after a redirect", "gh api fixture/log", "job log line"],
          [
            "binary download",
            "gh api -H 'Accept: application/octet-stream' fixture/asset | sha256sum | cut -c1-64",
            `${createHash("sha256").update(Buffer.alloc(6_000_000, 0xf1)).digest("hex")}\n`,
          ],
          ["missing", "gh api fixture/none 2>&1 >/dev/null || true", "gh: Not Found (HTTP 404)\n"],
          [
            "invalid",
            "gh api fixture/invalid 2>&1 >/dev/null || true",
            "gh: Validation Failed (HTTP 422)\n",
          ],
          [
            "not JSON",
            "printf plain | gh api fixture/diff --input - 2>&1 >/dev/null || true; gh api user --jq .login",
            "gh: Only JSON request bodies are supported here. (HTTP 415)\nalice\n",
          ],
        ] as const)
          expect.soft(await sh(command).catch((error) => error), name).toMatchObject({
            stdout: expected,
          });
      }
      if (user === "alice")
        await expect(guest("gh", ["api", "expired-fixture"])).rejects.toMatchObject({
          stderr: expect.stringContaining("Reconnect GitHub in your DM."),
        });
      else {
        connected = false;
        expect(lease).toBeDefined();
        await lease!.revoke();
        const afterForget = (await audit()).calls;
        await expect(commandEnv()).rejects.toThrow("GitHub account changed");
        execution.endRun();
        await execution.resolveForRun(admitted);
        expect(await commandEnv()).toBe(nativeEnv);
        const nativeGit = await guest("sh", [
          "-ec",
          `
git -C /tmp/writer config user.name 'Native author'
git -C /tmp/writer config user.email native@example.com
git -C /tmp/writer config credential.helper '!f() { if test "$1" = get; then echo username=native; echo password=inert-placeholder; fi; }; f'
printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 git -C /tmp/writer credential fill | grep -x username=native
git -C /tmp/writer commit -q --allow-empty -m 'native'
git -C /tmp/writer log -1 --format='%an <%ae>'`,
        ]);
        expect(nativeGit.stdout).toBe("username=native\nNative author <native@example.com>\n");
        expect((await audit()).calls).toBe(afterForget);
      }
      if (user === "alice")
        for (const [cmd, args] of [
          ["gh", ["api", "user"]],
          ["git", ["ls-remote", `https://github.com/acme/${user}`]],
        ] as const)
          await expect(guest(cmd, [...args])).rejects.toMatchObject({
            stderr: expect.stringContaining("Reconnect GitHub in your DM"),
          });
      expect(await instance()).toBe(started);
      execution.endRun();
    });
  }
  const pending = once(child, "message");
  child.send("effects");
  const [{ effects }] = await pending;
  expect([...new Set(effects.map((effect: string[]) => effect.join(" ")))]).toEqual(
    ["alice", "bob"].flatMap((u) => [
      `push ${u} /acme/${u}.git/git-receive-pack`,
      `pr ${u} /graphql`,
    ]),
  );
}, 120000);
