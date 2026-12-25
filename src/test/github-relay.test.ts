import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { relay, relayConnections } from "../sandbox/github-attachment.js";

function frame(id: number, type: number, body: Uint8Array = Buffer.alloc(0)) {
  const header = Buffer.alloc(9);
  header.writeUInt32BE(id, 0);
  header[4] = type;
  header.writeUInt32BE(body.length, 5);
  return Buffer.concat([header, body]);
}

async function host(handler: (socket: Socket) => void) {
  const dir = mkdtempSync(join(tmpdir(), "relay-"));
  const path = join(dir, "s");
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    handler(socket);
  });
  server.listen(path);
  await once(server, "listening");
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return path;
}

async function freePort() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw Error("No port");
  return { port: address.port, close: () => new Promise((done) => probe.close(done)) };
}

function start(path: string, port: number, limit = 64) {
  const child: ChildProcess = spawn(process.execPath, ["-e", relay(limit, port)], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const live = relayConnections(path, (bytes) => child.stdin!.write(bytes));
  child.stdin!.on("drain", live.drained);
  child.stdin!.on("error", () => undefined);
  child.stdout!.on("data", (bytes: Buffer) => live.receive(bytes));
  onTestFinished(() => {
    live.close();
    child.kill();
  });
  return { child, live, ready: once(child.stderr!, "data") };
}

test("many connections keep their own bytes through one stream", async () => {
  const path = await host((socket) => socket.pipe(socket));
  const reserved = await freePort();
  await reserved.close();
  await start(path, reserved.port).ready;
  await Promise.all(
    Array.from({ length: 40 }, async (_, index) => {
      const sent = Buffer.alloc(300_000 + index, index + 1);
      const socket = createConnection(reserved.port, "127.0.0.1");
      const received: Buffer[] = [];
      let size = 0;
      socket.on("data", (bytes: Buffer) => {
        received.push(bytes);
        size += bytes.length;
      });
      socket.write(sent);
      await vi.waitFor(() => expect(size).toBe(sent.length), { timeout: 10_000 });
      expect(Buffer.concat(received).equals(sent)).toBe(true);
      socket.destroy();
    }),
  );
}, 20_000);

test("a reader that stops does not fill memory or block another connection", async () => {
  const chunk = Buffer.alloc(256 * 1024, 7);
  let produced = 0;
  const path = await host((socket) => {
    socket.once("data", (first: Buffer) => {
      if (first.toString() !== "flood") {
        socket.write("quick");
        return;
      }
      const more = () => {
        let room = !socket.destroyed;
        while (room) {
          produced += chunk.length;
          room = socket.write(chunk);
        }
      };
      socket.on("drain", more);
      more();
    });
  });
  const reserved = await freePort();
  await reserved.close();
  await start(path, reserved.port).ready;
  const stuck = createConnection(reserved.port, "127.0.0.1");
  stuck.pause();
  stuck.write("flood");
  let settled = -1;
  await vi.waitFor(
    () => {
      const before = settled;
      settled = produced;
      expect(before).toBe(produced);
      expect(produced).toBeGreaterThan(0);
    },
    { interval: 300, timeout: 10_000 },
  );
  expect(settled).toBeLessThan(32 * 1024 * 1024);
  const other = createConnection(reserved.port, "127.0.0.1");
  other.write("hello");
  expect(((await once(other, "data"))[0] as Buffer).toString()).toBe("quick");
  let resumed = 0;
  stuck.on("data", (bytes: Buffer) => (resumed += bytes.length));
  stuck.resume();
  await vi.waitFor(() => expect(resumed).toBeGreaterThan(settled * 2), { timeout: 10_000 });
  stuck.destroy();
  other.destroy();
}, 20_000);

test("a relay that ignores pauses loses only the flooded connection", async () => {
  const sockets: Socket[] = [];
  const path = await host((socket) => {
    socket.pause();
    sockets.push(socket);
  });
  const sent: Buffer[] = [];
  const live = relayConnections(path, (bytes) => {
    sent.push(bytes);
    return true;
  });
  onTestFinished(live.close);
  live.receive(Buffer.concat([frame(1, 0), frame(2, 0)]));
  await vi.waitFor(() => expect(sockets).toHaveLength(2));
  const body = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 40; i++) live.receive(frame(1, 1, body));
  await vi.waitFor(() => expect(sent.some((b) => b.equals(frame(1, 2)))).toBe(true));
  expect(sent.some((b) => b.equals(frame(1, 3)))).toBe(true);
  expect(sent.some((b) => b.equals(frame(2, 2)))).toBe(false);
});

test("frames split at any byte are reassembled; malformed frames are refused", async () => {
  const seen: string[] = [];
  const path = await host((socket) => socket.on("data", (b: Buffer) => seen.push(b.toString())));
  const live = relayConnections(path, () => true);
  onTestFinished(live.close);
  for (const byte of Buffer.concat([frame(5, 0), frame(5, 1, Buffer.from("split"))]))
    live.receive(Buffer.from([byte]));
  await vi.waitFor(() => expect(seen.join("")).toBe("split"));
  expect(() => live.receive(frame(5, 0))).toThrow("Invalid relay connection");
  for (const bad of [frame(6, 9), Buffer.from([0, 0, 0, 6, 1, 255, 0, 0, 0])]) {
    const fresh = relayConnections(path, () => true);
    expect(() => fresh.receive(bad)).toThrow("Invalid relay frame");
  }
});

test("a new relay waits for the previous one to release the port", async () => {
  const held = await freePort();
  let released = false;
  onTestFinished(async () => {
    if (!released) await held.close();
  });
  const observe = `require("node:diagnostics_channel").subscribe("tracing:net.server.listen:error", ({error})=>{if(error.code==="EADDRINUSE")process.stdout.write("!")});`;
  const child = spawn(process.execPath, ["-e", observe + relay(64, held.port)]);
  onTestFinished(() => {
    child.kill();
  });
  const closed = once(child, "close");
  const notices: Buffer[] = [];
  child.stderr.on("data", (bytes: Buffer) => notices.push(bytes));
  const expectData = async (stream: typeof child.stdout) => {
    const first = await Promise.race([
      once(stream, "data").then(() => "data"),
      closed.then(([code]) => `relay closed: ${code}`),
    ]);
    expect(first).toBe("data");
  };
  await expectData(child.stdout);
  expect(notices).toHaveLength(0);
  await Promise.all([
    expectData(child.stderr),
    held.close().then(() => {
      released = true;
    }),
  ]);
  child.stdin.end();
  expect((await closed)[0]).toBe(0);
  expect(Buffer.concat(notices).toString()).toBe("mikan-relay-ready");
});
