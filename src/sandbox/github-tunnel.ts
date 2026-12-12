import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { Socket } from "node:net";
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
async function receive(
  computer: Computer,
  endpoint: string,
  req: IncomingMessage,
  res: ServerResponse,
) {
  try {
    const socket = req.socket;
    if (!(socket instanceof TLSSocket) || req.headersDistinct.host?.length !== 1) {
      sendGuidance(req, res, 400, githubRouteGuidance);
      return;
    }
    if (computeSize(req) > limit) {
      sendGuidance(req, res, 413, githubSizeGuidance);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) {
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
    socket.setTimeout(30_000, close);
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
