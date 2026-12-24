import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer } from "node:net";
import { connect } from "node:tls";
import { once } from "node:events";
import { test, expect, vi } from "vitest";
import { openGithubComputer } from "../sandbox/github-computer.js";
import { createGithubLeaf } from "../sandbox/github-leaf.js";
import { githubTunnel } from "../sandbox/github-tunnel.js";

test("leaving a stalled download frees its place at once", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "gh-stall-"));
  const controller = new AbortController();
  const leaf = createGithubLeaf();
  const cancel = vi.fn();
  const stalled = vi.fn(async () => {
    let stop!: (reason: Error) => void;
    const stopped = new Promise<never>((_, reject) => (stop = reject));
    async function* stream() {
      yield await stopped;
    }
    return {
      status: 200,
      contentType: "application/x-git-upload-pack-result",
      body: Buffer.alloc(0),
      stream: stream(),
      cancel() {
        cancel();
        stop(Error("cancelled"));
      },
    };
  });
  const api = vi.fn(async () => ({ status: 200, body: Buffer.from("still-works") }));
  const grant = { current: () => true, signal: controller.signal, api, git: stalled };
  const computer = openGithubComputer({
    instance: "engine",
    observe: async () => "engine",
    owner: {
      signal: controller.signal,
      current: () => true,
      linked: () => true,
      grant: async () => grant,
    },
  });
  const server = createServer(githubTunnel(computer, leaf));
  const path = join(root, "proxy.sock");
  server.listen(path);
  await once(server, "listening");
  onTestFinished(() => {
    controller.abort();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  async function open(host: string, request: string) {
    const socket = createConnection(path);
    await once(socket, "connect");
    socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
    await once(socket, "data");
    const client = connect({ socket, servername: host, ca: leaf.cert });
    client.on("error", () => undefined);
    await once(client, "secureConnect");
    client.write(request);
    return client;
  }
  const clone =
    "POST /acme/demo.git/git-upload-pack HTTP/1.1\r\nHost: github.com\r\nContent-Length: 4\r\n\r\n0000";
  const clones = await Promise.all(Array.from({ length: 6 }, () => open("github.com", clone)));
  await vi.waitFor(() => expect(stalled).toHaveBeenCalledTimes(6));
  const waiting = await open(
    "api.github.com",
    "GET /user HTTP/1.1\r\nHost: api.github.com\r\n\r\n",
  );
  expect(api).not.toHaveBeenCalled();
  const answer = once(waiting, "data");
  for (const client of clones) client.destroy();
  expect((await answer)[0].toString()).toContain("still-works");
  await vi.waitFor(() => expect(cancel.mock.calls.length).toBeGreaterThanOrEqual(6));
});

test("a live TLS tunnel rejects changed inner authority, never passes guest auth to upstream, and closes on revocation", async ({
  onTestFinished,
}) => {
  const root = mkdtempSync(join(tmpdir(), "gh-egress-"));
  const key = join(root, "leaf.key"),
    cert = join(root, "leaf.crt");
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
      "subjectAltName=DNS:api.github.com",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const controller = new AbortController();
  const api = vi.fn(async () => ({ status: 200, body: Buffer.from("synthetic-user") }));
  const grant = { current: () => true, signal: controller.signal, api };
  const computer = openGithubComputer({
    instance: "engine",
    observe: async () => "engine",
    owner: {
      signal: controller.signal,
      current: () => true,
      linked: () => true,
      grant: async () => grant,
    },
  });
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  const server = createServer(githubTunnel(computer, tls));
  const path = join(root, "proxy.sock");
  server.listen(path);
  await once(server, "listening");
  onTestFinished(() => {
    controller.abort();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const socket = createConnection(path);
  await once(socket, "connect");
  socket.write("CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n");
  expect((await once(socket, "data"))[0].toString()).toContain("200");
  const client = connect({ socket, servername: "api.github.com", ca: tls.cert });
  await once(client, "secureConnect");
  client.write(
    "GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: Bearer guest-canary\r\nX-OO-Connector-App-Id: foreign\r\n\r\n",
  );
  expect((await once(client, "data"))[0].toString()).toContain("synthetic-user");
  expect(JSON.stringify(api.mock.calls)).not.toMatch(/guest-canary|foreign/);
  client.write("GET /user HTTP/1.1\r\nHost: github.com\r\n\r\n");
  expect((await once(client, "data"))[0].toString()).not.toContain("synthetic-user");
  expect(api).toHaveBeenCalledTimes(1);
  const closed = once(client, "close");
  controller.abort();
  await closed;
});
