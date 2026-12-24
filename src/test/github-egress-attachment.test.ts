import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, test, vi } from "vitest";
import { openGithubComputer } from "../sandbox/github-computer.js";
import { githubGuestEnv } from "../sandbox/github-guest.js";
import { githubComputerListener } from "../sandbox/github-attachment.js";
const run = promisify(execFile);
const image = "mikan-sandbox:local-arm64";
const available =
  spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status === 0;
test.skipIf(!available)(
  "the engine-addressed relay serves only the bound guest loopback and carries neither host credential nor signing key into either guest",
  async ({ onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), "egress-loop-"));
    const guests: string[] = [];
    const network = "mikan-egress-test-" + root.split("-").at(-1);
    await run("docker", [
      "network",
      "create",
      "--internal",
      "--subnet",
      `198.18.${process.pid % 256}.${16 * (process.pid % 16)}/28`,
      network,
    ]);
    const generation = new AbortController();
    onTestFinished(async () => {
      generation.abort();
      await Promise.all(guests.map((id) => run("docker", ["rm", "-f", id])));
      await run("docker", ["network", "rm", network]);
      rmSync(root, { recursive: true, force: true });
    });
    for (let i = 0; i < 2; i++)
      guests.push(
        (
          await run("docker", [
            "run",
            "--rm",
            "--network",
            network,
            "-d",
            image,
            "sleep",
            "infinity",
          ])
        ).stdout.trim(),
      );
    const [owner, sibling] = guests;
    const key = join(root, "key"),
      cert = join(root, "cert");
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
        "/CN=api.github.com",
        "-addext",
        "subjectAltName=DNS:api.github.com,DNS:github.com",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    const ca = readFileSync(cert);
    for (const id of guests) await run("docker", ["cp", cert, `${id}:/tmp/test-ca.crt`]);
    const secret = "host-only-oc-" + root.split("-").at(-1);
    const oc = vi.fn(async (authorization: string) => {
      if (authorization !== `Bearer ${secret}`) throw new Error("bad synthetic OC grant");
      return { status: 200, body: Buffer.from("only-owner") };
    });
    const sender = vi.fn(() => oc(`Bearer ${secret}`));
    const grant = { signal: generation.signal, current: () => true, api: sender };
    const computer = openGithubComputer({
      instance: owner!,
      observe: async () => owner,
      owner: {
        signal: generation.signal,
        current: () => true,
        linked: () => true,
        grant: async () => grant,
      },
    });
    await githubComputerListener("docker", { cert: ca, key: readFileSync(key) })(owner!, computer);
    const fetch = (id: string, host = "127.0.0.1") =>
      run("docker", [
        "exec",
        id,
        "curl",
        "--max-time",
        "4",
        "--silent",
        "--show-error",
        "--cacert",
        "/tmp/test-ca.crt",
        "--proxy",
        `http://${host}:17443`,
        "https://api.github.com/user",
      ]);
    expect((await fetch(owner!)).stdout).toBe("only-owner");
    await expect(fetch(sibling!)).rejects.toThrow();
    const ip = (
      await run("docker", [
        "inspect",
        "-f",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        owner!,
      ])
    ).stdout.trim();
    expect(ip).toMatch(/^198\.18\./);
    await expect(fetch(sibling!, ip)).rejects.toThrow();
    const otherLife = new AbortController();
    onTestFinished(() => otherLife.abort());
    const otherApi = vi.fn(async () => ({ status: 200, body: Buffer.from("other-owner") }));
    const other = openGithubComputer({
      instance: sibling!,
      observe: async () => sibling,
      owner: {
        signal: otherLife.signal,
        current: () => true,
        linked: () => true,
        grant: async () => ({ signal: otherLife.signal, current: () => true, api: otherApi }),
      },
    });
    await githubComputerListener("docker", { cert: ca, key: readFileSync(key) })(sibling!, other);
    expect((await fetch(sibling!)).stdout).toBe("other-owner");
    const gh = (id: string) =>
      run("docker", [
        "exec",
        "-e",
        "GH_TOKEN=mikan-inert",
        "-e",
        "HTTPS_PROXY=http://127.0.0.1:17443",
        "-e",
        "SSL_CERT_FILE=/tmp/test-ca.crt",
        "-e",
        "GH_NO_UPDATE_NOTIFIER=1",
        id,
        "gh",
        "api",
        "user",
      ]);
    expect((await gh(owner!)).stdout).toContain("only-owner");
    expect(oc.mock.calls).toEqual([[`Bearer ${secret}`], [`Bearer ${secret}`]]);
    for (const id of guests) {
      await run("docker", [
        "exec",
        id,
        "sh",
        "-ec",
        "echo observable-file-control >/tmp/egress-observer",
      ]);
      const changed = (await run("docker", ["diff", id])).stdout
        .split("\n")
        .filter((line) => /^[AC] /.test(line))
        .map((line) => line.slice(2));
      const files = (
        await run("docker", [
          "exec",
          id,
          "node",
          "-e",
          `const fs=require('node:fs');for(const p of process.argv.slice(1)){const st=fs.lstatSync(p);if(st.isFile()){if(st.size>8*1024*1024)throw Error('uninspected file');process.stdout.write(fs.readFileSync(p));}}`,
          ...changed,
        ])
      ).stdout;
      const processState = (
        await run("docker", [
          "exec",
          id,
          "sh",
          "-c",
          `env; git config --list; for p in /proc/[0-9]*/cmdline /proc/[0-9]*/environ; do tr '\\000' ' ' < "$p" 2>/dev/null || :; done`,
        ])
      ).stdout;
      expect(files).toContain("observable-file-control");
      expect(files + processState).not.toContain(secret);
      expect(files + processState).not.toContain(readFileSync(key, "utf8").split("\n")[1]);
    }
    generation.abort();
    await expect(fetch(owner!)).rejects.toThrow();
    expect((await fetch(sibling!)).stdout).toBe("other-owner");
    otherApi.mockResolvedValueOnce({ status: 401, body: Buffer.from("upstream-secret-canary") });
    const denied = () =>
      run("docker", [
        "exec",
        sibling!,
        "curl",
        "--max-time",
        "4",
        "--silent",
        "--show-error",
        "--write-out",
        "\\n%{http_code}",
        "--cacert",
        "/tmp/test-ca.crt",
        "--proxy",
        "http://127.0.0.1:17443",
        "https://api.github.com/user",
      ]);
    expect((await denied()).stdout).toBe("Reconnect GitHub in your DM.\n401");
    await expect(gh(sibling!)).rejects.toMatchObject({
      stderr: expect.stringContaining("Reconnect GitHub in your DM"),
    });
    await expect(
      run("docker", [
        "exec",
        ...Object.entries(githubGuestEnv("/usr/bin", undefined))
          .filter(([name]) => name !== "PATH")
          .flatMap(([name, value]) => [
            "-e",
            `${name}=${value.replace("/etc/mikan/github-egress.crt", "/tmp/test-ca.crt")}`,
          ]),
        "-e",
        "GIT_TERMINAL_PROMPT=0",
        "-e",
        "GIT_SSL_CAINFO=/tmp/test-ca.crt",
        "-e",
        "HTTPS_PROXY=http://127.0.0.1:17443",
        sibling!,
        "git",
        "ls-remote",
        "https://github.com/acme/example.git",
      ]),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("Reconnect GitHub in your DM") });
    expect(otherApi).toHaveBeenCalledTimes(3);
    expect(sender).toHaveBeenCalledTimes(2);
  },
  30000,
);
