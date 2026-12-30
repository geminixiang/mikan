import { isInstanceId } from "./oci.js";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
const maxConnections = 64;
const maxFrame = 1024 * 1024;
const maxQueued = 16 * 1024 * 1024;
const headerSize = 9;
const readyMarker = "mikan-relay-ready";
const [opened, data, closed, pause, resume] = [0, 1, 2, 3, 4];

export function relay(limit: number, listenPort: number, guestSetup = "") {
  return `const net=require("node:net");
const clients=new Map(),full=new Set(),slow=new Set();let next=1,held=Buffer.alloc(0),tries=0;
const send=(id,type,body=Buffer.alloc(0))=>{const h=Buffer.alloc(${headerSize});h.writeUInt32BE(id,0);h[4]=type;h.writeUInt32BE(body.length,5);return process.stdout.write(Buffer.concat([h,body]))};
process.stdout.on("drain",()=>{for(const c of full)if(!slow.has(c))c.resume();full.clear()});
process.stdout.on("error",()=>process.exit(0));
const server=net.createServer((c)=>{
if(clients.size>=${limit}){c.destroy();return}
const id=next++;clients.set(id,c);send(id,${opened});
c.on("data",(b)=>{if(!send(id,${data},b)){full.add(c);c.pause()}});
c.on("drain",()=>send(id,${resume}));
c.on("error",()=>c.destroy());
c.on("close",()=>{full.delete(c);slow.delete(c);if(clients.delete(id))send(id,${closed})})});
process.stdin.on("data",(b)=>{held=held.length?Buffer.concat([held,b]):b;
while(held.length>=${headerSize}){const size=held.readUInt32BE(5);if(held.length<${headerSize}+size)return;
const id=held.readUInt32BE(0),type=held[4],c=clients.get(id);
if(c&&type===${data}&&!c.write(Buffer.from(held.subarray(${headerSize},${headerSize}+size))))send(id,${pause});
if(c&&type===${pause}){slow.add(c);c.pause()}
if(c&&type===${resume}){slow.delete(c);if(!full.has(c))c.resume()}
if(c&&type===${closed}){clients.delete(id);c.end()}
held=held.subarray(${headerSize}+size)}});
process.stdin.on("end",()=>process.exit(0));
server.once("listening",()=>{${guestSetup}
process.stderr.write("${readyMarker}")});
const listen=()=>server.listen({host:"127.0.0.1",port:${listenPort}});
server.on("error",(e)=>{if(e.code!=="EADDRINUSE"||++tries>60)process.exit(1);setTimeout(listen,100)});
listen();`;
}

function frame(id: number, type: number, body: Uint8Array = Buffer.alloc(0)) {
  const header = Buffer.alloc(headerSize);
  header.writeUInt32BE(id, 0);
  header[4] = type;
  header.writeUInt32BE(body.length, 5);
  return Buffer.concat([header, body]);
}

export function relayConnections(path: string, send: (bytes: Buffer) => boolean) {
  const links = new Map<number, Socket>();
  const full = new Set<Socket>();
  const slow = new Set<Socket>();
  let held: Buffer = Buffer.alloc(0);
  function open(id: number) {
    if (links.has(id) || links.size >= maxConnections) throw Error("Invalid relay connection");
    const link = createConnection(path);
    links.set(id, link);
    link.on("data", (bytes: Buffer) => {
      if (send(frame(id, data, bytes))) return;
      full.add(link);
      link.pause();
    });
    link.on("drain", () => send(frame(id, resume)));
    link.on("error", () => link.destroy());
    link.on("close", () => {
      full.delete(link);
      slow.delete(link);
      if (links.delete(id)) send(frame(id, closed));
    });
  }
  function write(id: number, link: Socket, body: Buffer) {
    if (link.writableLength > maxQueued) link.destroy();
    else if (!link.write(body)) send(frame(id, pause));
  }
  function handle(id: number, type: number, body: Buffer) {
    if (type === opened) {
      open(id);
      return;
    }
    const link = links.get(id);
    if (!link) return;
    if (type === data) write(id, link, body);
    else if (type === pause) {
      slow.add(link);
      link.pause();
    } else if (type === resume) {
      slow.delete(link);
      if (!full.has(link)) link.resume();
    } else {
      links.delete(id);
      link.destroy();
    }
  }
  return {
    receive(bytes: Buffer) {
      held = held.length ? Buffer.concat([held, bytes]) : bytes;
      while (held.length >= headerSize) {
        const type = held[4]!;
        const size = held.readUInt32BE(5);
        if (size > maxFrame || type > resume) throw Error("Invalid relay frame");
        if (held.length < headerSize + size) return;
        const id = held.readUInt32BE(0);
        const body = Buffer.from(held.subarray(headerSize, headerSize + size));
        held = held.subarray(headerSize + size);
        handle(id, type, body);
      }
    },
    drained() {
      for (const link of full) if (!slow.has(link)) link.resume();
      full.clear();
    },
    close() {
      for (const link of links.values()) link.destroy();
      links.clear();
    },
  };
}

interface RelayOptions {
  engine: string;
  instance: string;
  path: string;
  listen: number;
  signal: AbortSignal;
  failed(): void;
  guestSetup?: string;
}
export function startRelay(options: RelayOptions): Promise<void> {
  const { engine, instance, path, listen, signal, failed } = options;
  return new Promise((ready, reject) => {
    if (signal.aborted) {
      reject(new Error("Retired computer"));
      return;
    }
    const child = spawn(
      engine,
      [
        "exec",
        "-i",
        instance,
        "/usr/local/bin/node",
        "-e",
        relay(maxConnections, listen, options.guestSetup),
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let ended = false;
    const live = relayConnections(path, (bytes) => (ended ? true : child.stdin.write(bytes)));
    const timer = setTimeout(stop, 8000);
    timer.unref();
    function stop() {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      live.close();
      if (signal.aborted && options.guestSetup) {
        child.stdin.end();
        const deadline = setTimeout(() => child.kill(), 2000).unref();
        child.once("close", () => clearTimeout(deadline));
      } else {
        child.stdin.destroy();
        child.kill();
      }
      reject(new Error("Computer relay unavailable"));
      if (!signal.aborted) failed();
    }
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    child.on("close", stop);
    child.stdin.on("error", stop);
    child.stdin.on("drain", live.drained);
    child.stdout.on("data", (bytes: Buffer) => {
      if (ended) return;
      try {
        live.receive(bytes);
      } catch {
        stop();
      }
    });
    let notice = "";
    child.stderr.on("data", (bytes: Buffer) => {
      if (notice.length > 4096) return;
      notice += bytes.toString();
      if (!notice.includes(readyMarker)) return;
      clearTimeout(timer);
      ready();
    });
  });
}
interface ListenerOptions extends Omit<RelayOptions, "path"> {
  accept(socket: Socket): void;
}
export async function listenRelay(options: ListenerOptions) {
  const { instance, signal, failed } = options;
  if (!isInstanceId(instance)) throw new Error("Expected immutable engine instance");
  signal.throwIfAborted();
  const dir = mkdtempSync(join(tmpdir(), "mge-"));
  const path = join(dir, "relay");
  const server = createServer(options.accept);
  const close = () => {
    server.close();
    rmSync(dir, { force: true, recursive: true });
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    server.listen(path);
    await once(server, "listening", { signal });
    await startRelay({ ...options, path });
  } catch (error) {
    failed();
    throw error;
  }
}
