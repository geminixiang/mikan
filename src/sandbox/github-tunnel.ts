import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { Socket } from "node:net";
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
let buffered = 0;
async function receive(
  computer: Computer,
  endpoint: string,
  req: IncomingMessage,
  res: ServerResponse,
) {
  let size = 0;
  try {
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
    });
    if (reply.status >= 400) {
      sendGuidance(req, res, reply.status, reply.body.toString());
      return;
    }
    if (reply.contentType) res.setHeader("content-type", reply.contentType);
    res
      .writeHead(reply.status, { "cache-control": "no-store", "content-length": reply.body.length })
      .end(reply.body);
  } catch {
    if (!res.headersSent) sendGuidance(req, res, 502, githubRetryGuidance);
    else res.end();
  } finally {
    buffered -= size;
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
function gitProtocol(req: IncomingMessage) {
  const value = req.headers["git-protocol"];
  return value === "version=1" || value === "version=2" ? value : undefined;
}
function computeSize(req: IncomingMessage) {
  return Number(req.headers["content-length"] ?? 0);
}
export function githubTunnel(computer: Computer, leaf: Leaf) {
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
        void receive(computer, endpoint, message, response);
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
