import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { githubTunnel } from "./github-tunnel.js";
import type { GithubEgressInstallation } from "./types.js";
const port = 17443;
const relay = `const net=require('node:net');const s=net.createServer(c=>{s.close();process.stderr.write('A');c.pipe(process.stdout);process.stdin.pipe(c);c.on('error',()=>process.exit(1));c.on('close',()=>process.exit(0));});process.stdin.on('end',()=>process.exit(0));process.stdin.resume();s.on('error',()=>process.exit(1));s.listen({host:'127.0.0.1',port:${port},reusePort:true},()=>process.stderr.write('R'));`;
interface WorkerOptions {
  engine: string;
  instance: string;
  path: string;
  signal: AbortSignal;
  failed(): void;
}
function relayWorker(options: WorkerOptions, previousClosed = Promise.resolve()): Promise<void> {
  return new Promise((ready, reject) => {
    if (options.signal.aborted) {
      reject(new Error("Retired computer"));
      return;
    }
    const child = spawn(
      options.engine,
      ["exec", "-i", options.instance, "/usr/local/bin/node", "-e", relay],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let link: Socket | undefined,
      started = false,
      ended = false;
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    const timer = setTimeout(stop, 8000);
    timer.unref();
    function stop() {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", stop);
      link?.destroy();
      child.stdin.destroy();
      child.kill();
      reject(new Error("GitHub computer attachment unavailable"));
    }
    options.signal.addEventListener("abort", stop, { once: true });
    child.on("error", () => {
      stop();
      options.failed();
    });
    child.stdin.on("error", () => link?.destroy());
    child.stderr.on("data", (chunk: Buffer) => {
      for (const marker of chunk) {
        if (ended) return;
        if (marker === 82 && !started) {
          started = true;
          clearTimeout(timer);
          ready();
        } else if (marker === 65 && started && !link) {
          link = createConnection(options.path);
          link.on("error", stop);
          link.on("close", () => child.stdin.end());
          const client = link;
          void previousClosed
            .then(() => relayWorker(options, closed))
            .then(() => {
              if (ended) return;
              client.pipe(child.stdin);
              child.stdout.pipe(client);
            })
            .catch(options.failed);
        } else {
          stop();
          options.failed();
        }
      }
    });
    child.on("close", () => {
      stop();
      if (!link && !options.signal.aborted) options.failed();
    });
  });
}
export function githubComputerListener(
  engine: string,
  leaf: Parameters<typeof githubTunnel>[1],
): GithubEgressInstallation["listen"] {
  return async (instance, computer) => {
    if (!/^[a-f0-9]{64}$/.test(instance)) throw new Error("Expected immutable engine instance");
    computer.signal.throwIfAborted();
    const dir = mkdtempSync(join(tmpdir(), "mge-"));
    const path = join(dir, "relay");
    const server = createServer(githubTunnel(computer, leaf));
    const close = () => {
      server.close();
      rmSync(dir, { force: true, recursive: true });
    };
    computer.signal.addEventListener("abort", close, { once: true });
    try {
      server.listen(path);
      await once(server, "listening", { signal: computer.signal });
      const opts = { engine, instance, path, signal: computer.signal, failed: computer.close };
      await Promise.all([relayWorker(opts), relayWorker(opts)]);
    } catch (error) {
      computer.close();
      throw error;
    }
  };
}
