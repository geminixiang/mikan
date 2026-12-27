import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { TLSSocket } from "node:tls";
import {
  type openGithubComputer,
  githubConnectHost,
  githubRetryGuidance,
  githubRouteGuidance,
  githubSizeGuidance,
} from "./github-computer.js";
type Computer = ReturnType<typeof openGithubComputer>;
interface Leaf {
  key: Buffer;
  cert: Buffer;
}
const limit = 4 * 1024 * 1024;
const gitLimit = 128 * 1024 * 1024;
const maxActive = 6;
const maxWaiting = 128;
let buffered = 0;
export function requestGate() {
  let active = 0;
  const waiting: (() => void)[] = [];
  return {
    async enter() {
      if (active < maxActive) {
        active++;
        return true;
      }
      if (waiting.length >= maxWaiting) return false;
      await new Promise<void>((resolve) => waiting.push(resolve));
      return true;
    },
    leave() {
      const next = waiting.shift();
      if (next) next();
      else active--;
    },
  };
}
async function receive(
  computer: Computer,
  gate: ReturnType<typeof requestGate>,
  endpoint: string,
  req: IncomingMessage,
  res: ServerResponse,
) {
  if (!(await gate.enter())) {
    sendGuidance(req, res, 503, "Too many GitHub requests at once. Try again shortly.");
    return;
  }
  let size = 0;
  let cancel: (() => void) | undefined;
  try {
    if (res.destroyed) return;
    const socket = req.socket;
    if (!(socket instanceof TLSSocket) || req.headersDistinct.host?.length !== 1) {
      sendGuidance(req, res, 400, githubRouteGuidance);
      return;
    }
    const git = /^\/[^/]+\/[^/]+\/git-(?:upload|receive)-pack$/.test(req.url ?? "");
    const maximum = git ? gitLimit : limit;
    if (computeSize(req) > maximum) {
      sendGuidance(req, res, 413, githubSizeGuidance);
      return;
    }
    const encoding = req.headers["content-encoding"];
    if (encoding && encoding !== "gzip" && encoding !== "x-gzip") {
      sendGuidance(req, res, 415, githubRouteGuidance);
      return;
    }
    const chunks: Buffer[] = [];
    const source = encoding ? req.pipe(createGunzip()) : req;
    for await (const chunk of source) {
      size += chunk.length;
      buffered += chunk.length;
      if (size > maximum || buffered > 2 * gitLimit) {
        sendGuidance(req, res, 413, githubSizeGuidance);
        return;
      }
      chunks.push(Buffer.from(chunk));
    }
    const reply = await computer.dispatch({
      connect: endpoint,
      sni: "servername" in socket && typeof socket.servername === "string" ? socket.servername : "",
      authority: req.headers.host ?? "",
      path: req.url ?? "",
      method: req.method ?? "",
      body: Buffer.concat(chunks),
      protocol: gitProtocol(req),
      headers: apiHeaders(req),
    });
    cancel = reply.cancel;
    if (cancel) res.once("close", cancel);
    if (res.destroyed) return;
    if (reply.status >= 400 && !reply.headers) {
      sendGuidance(req, res, reply.status, reply.body.toString());
      return;
    }
    for (const [name, value] of Object.entries(reply.headers ?? {})) res.setHeader(name, value);
    if (reply.contentType) res.setHeader("content-type", reply.contentType);
    if (reply.stream) {
      res.writeHead(reply.status, { "cache-control": "no-store" });
      await pipeline(Readable.from(reply.stream), res);
      return;
    }
    res
      .writeHead(reply.status, { "cache-control": "no-store", "content-length": reply.body.length })
      .end(reply.body);
  } catch {
    if (!res.headersSent) sendGuidance(req, res, 502, githubRetryGuidance);
    else res.destroy();
  } finally {
    cancel?.();
    buffered -= size;
    gate.leave();
  }
}
function sendGuidance(req: IncomingMessage, res: ServerResponse, status: number, message: string) {
  const cli = /^(?:GitHub CLI|gh\/)/i.test(req.headers["user-agent"] ?? "");
  const body = cli ? JSON.stringify({ message }) : message;
  res
    .writeHead(status, {
      connection: "close",
      "cache-control": "no-store",
      "content-type": cli ? "application/json" : "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(body),
    })
    .end(body);
}
function apiHeaders(req: IncomingMessage) {
  const kept: Record<string, string> = {};
  for (const name of ["accept", "content-type", "graphql-features"]) {
    const value = req.headers[name];
    if (typeof value === "string") kept[name] = value;
  }
  return kept;
}
function gitProtocol(req: IncomingMessage) {
  const value = req.headers["git-protocol"];
  return value === "version=1" || value === "version=2" ? value : undefined;
}
function computeSize(req: IncomingMessage) {
  return Number(req.headers["content-length"] ?? 0);
}
export function githubTunnel(computer: Computer, leaf: Leaf) {
  const gate = requestGate();
  return (socket: Socket) => {
    const close = () => socket.destroy();
    if (computer.signal.aborted) {
      close();
      return;
    }
    computer.signal.addEventListener("abort", close, { once: true });
    socket.once("close", () => computer.signal.removeEventListener("abort", close));
    socket.on("error", close);
    socket.setTimeout(150_000, close);
    const proxy = httpServer((_req, res) => sendGuidance(_req, res, 403, githubRouteGuidance));
    proxy.on("connect", (req, client, head) => {
      const endpoint = req.url ?? "";
      if (
        !githubConnectHost(endpoint) ||
        req.headersDistinct.host?.length !== 1 ||
        req.headers.host !== endpoint ||
        head.length ||
        computer.signal.aborted
      ) {
        client.end(
          `HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(githubRouteGuidance)}\r\n\r\n${githubRouteGuidance}`,
        );
        return;
      }
      const tls = httpsServer({ ...leaf, minVersion: "TLSv1.2" }, (message, response) => {
        void receive(computer, gate, endpoint, message, response);
      });
      tls.on("clientError", close);
      tls.on("tlsClientError", close);
      tls.on("upgrade", close);
      tls.on("connect", close);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      tls.emit("connection", client);
    });
    proxy.on("clientError", close);
    proxy.emit("connection", socket);
  };
}
