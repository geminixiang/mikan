import { issueTestLink } from "./fixtures/host-links.js";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InMemoryDesktopTokenStore } from "../adapters/web/desktop/index.js";
import { startWebServer } from "../adapters/web/server.js";
import { createOfficeAddress } from "../office/index.js";
import { createWorkspace } from "./workspace-fixture.js";

let server: Server | undefined;
const sockets = new Set<Socket>();
afterEach(async () => {
  if (server) {
    server.close();
    for (const socket of sockets) socket.destroy();
    await once(server, "close");
  }
  sockets.clear();
  server = undefined;
});

function fakeDesktop() {
  const upstream = new PassThrough();
  const output = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { kill: vi.fn() });
  const desktop = {
    start: vi.fn(async () => "ready" as const),
    connect: vi.fn(() => ({ input: upstream, output, process: proc, close: vi.fn() })),
  };
  return { desktop, upstream, output };
}

async function serve(desktop: ReturnType<typeof fakeDesktop>["desktop"]) {
  const served = await serveWithStore(desktop);
  return served;
}

async function serveWithStore(desktop: ReturnType<typeof fakeDesktop>["desktop"]) {
  const tokenStore = new InMemoryDesktopTokenStore(issueTestLink);
  const workspace = createWorkspace({
    root: "/tmp/mikan-desktop-web",
    stateDir: "/tmp/mikan-desktop-web/state",
  });
  const office = workspace.office(createOfficeAddress("slack", "D123"));
  const started = await tokenStore.bindLaunch(async () => office.key, desktop)(undefined);
  if (typeof started === "string") throw new Error("Test desktop did not start");
  const { token } = started;
  server = startWebServer({
    port: 0,
    host: "127.0.0.1",
    desktop: { tokenStore, desktop },
  });
  server.on("connection", (socket: Socket) => sockets.add(socket));
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, port, token, key: office.key, tokenStore };
}

describe("desktop web routes", () => {
  test("a valid link serves the desktop page, a forged one does not", async () => {
    const { desktop } = fakeDesktop();
    const { base, token } = await serve(desktop);

    const page = await fetch(`${base}/desktop?token=${token}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("desktop/novnc/core/rfb.js");
    expect(html).toContain(">Reconnect</button>");
    expect(html).toContain("/pi-desktop");
    expect(html).not.toContain(token);

    const denied = await fetch(`${base}/desktop?token=forged`);
    expect(denied.status).toBe(404);
    expect(await denied.text()).toContain("/pi-desktop");
  });

  test("serves the noVNC client modules and nothing outside them", async () => {
    const { desktop } = fakeDesktop();
    const { base } = await serve(desktop);

    const rfb = await fetch(`${base}/desktop/novnc/core/rfb.js`);
    expect(rfb.status).toBe(200);
    expect(rfb.headers.get("content-type")).toContain("javascript");
    expect((await fetch(`${base}/desktop/novnc/package.json`)).status).toBe(404);
    expect((await fetch(`${base}/desktop/novnc/core/..%2f..%2fpackage.json`)).status).toBe(404);
  });

  test("the WebSocket forwards to the office desktop only with a valid token", async () => {
    const { desktop, upstream, output } = fakeDesktop();
    const { base, token, key } = await serve(desktop);
    const forwarded: string[] = [];
    upstream.on("data", (chunk: Buffer) => forwarded.push(chunk.toString()));

    const forged = new WebSocket(`${base.replace("http", "ws")}/desktop/ws?token=forged`);
    await new Promise((resolve) => forged.addEventListener("error", resolve));
    expect(desktop.connect).not.toHaveBeenCalled();

    const socket = new WebSocket(`${base.replace("http", "ws")}/desktop/ws?token=${token}`);
    await vi.waitFor(() => expect(forwarded.join("")).toMatch(/upgrade: websocket/i));
    expect(desktop.start).toHaveBeenCalledWith(key);
    expect(desktop.connect).toHaveBeenCalledWith(key);
    expect(forwarded.join("")).toMatch(/^GET \/ HTTP\/1\.1\r\nHost: 127\.0\.0\.1\r\n/);
    const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
    output.end();
    await closed;
  });
});

function upgradeRequest(token: string): string {
  return [
    `GET /desktop/ws?token=${token} HTTP/1.1`,
    "Host: 127.0.0.1",
    "Upgrade: websocket",
    "Connection: Upgrade",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "Sec-WebSocket-Version: 13",
    "",
    "",
  ].join("\r\n");
}

async function resetAfterSending(port: number, request: string): Promise<void> {
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(request);
  socket.resetAndDestroy();
  await once(socket, "close");
}

describe("desktop WebSocket failures", () => {
  test("a client that resets during refusal or desktop start does not crash the daemon", async () => {
    const { desktop, output } = fakeDesktop();
    const { port, token, base } = await serve(desktop);
    let release!: () => void;
    desktop.start
      .mockClear()
      .mockImplementation(() => new Promise((resolve) => (release = () => resolve("ready"))));
    const errors: unknown[] = [];
    const onError = (error: unknown) => errors.push(error);
    process.on("uncaughtException", onError);
    try {
      for (let i = 0; i < 3; i++) await resetAfterSending(port, upgradeRequest("forged"));
      await resetAfterSending(port, upgradeRequest(token));
      await vi.waitFor(() => expect(desktop.start).toHaveBeenCalled());
      release();
      await desktop.start.mock.results.at(-1)?.value;
      const forwarded = await resetAfterSending(
        port,
        `GET /desktop/ws HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Forwarded-Host: a b\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`,
      );
      void forwarded;
      expect((await fetch(`${base}/health`)).status).toBe(200);
    } finally {
      process.off("uncaughtException", onError);
      output.end();
    }
    expect(errors).toEqual([]);
  });

  test.each([0, 1])(
    "a bearer that expires during startup cannot forward an upgrade (%i ms after expiry)",
    async (elapsed) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const { desktop, upstream } = fakeDesktop();
        const { port, token, tokenStore } = await serveWithStore(desktop);
        const deadline = tokenStore.peek(token)!.expiresAt;
        desktop.start.mockImplementationOnce(async () => {
          vi.setSystemTime(deadline + elapsed);
          return "ready";
        });
        const socket = connect(port, "127.0.0.1");
        let response = "";
        socket.on("data", (data) => {
          response += data.toString();
        });
        await once(socket, "connect");
        socket.write(upgradeRequest(token));
        await once(socket, "close");
        expect(desktop.connect).not.toHaveBeenCalled();
        expect(upstream.readableLength).toBe(0);
        expect(response).toMatch(/^HTTP\/1\.1 403 /);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test("an open desktop connection closes when its link expires", async () => {
    const { desktop, output } = fakeDesktop();
    const { base, token, tokenStore } = await serve(desktop);
    const record = tokenStore.peek(token)!;
    record.expiresAt = Date.now() + 300;

    const socket = new WebSocket(`${base.replace("http", "ws")}/desktop/ws?token=${token}`);
    await vi.waitFor(() => expect(desktop.connect).toHaveBeenCalled());
    const closed = new Promise((resolve) => socket.addEventListener("close", resolve));
    await closed;
    output.end();
  });

  test("a malformed noVNC path is a 404, not a server error", async () => {
    const { desktop } = fakeDesktop();
    const { base } = await serve(desktop);

    expect((await fetch(`${base}/desktop/novnc/core/%E0%A4%A.js`)).status).toBe(404);
  });
});
