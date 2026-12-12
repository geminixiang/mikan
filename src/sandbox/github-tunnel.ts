import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { type openGithubComputer, githubConnectHost } from "./github-computer.js";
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
    if (
      !(socket instanceof TLSSocket) ||
      req.headersDistinct.host?.length !== 1 ||
      computeSize(req) > limit
    ) {
      res.writeHead(400).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) {
        res.writeHead(413, { connection: "close" }).end();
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
    if (reply.status === 401) {
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.setHeader("connection", "close");
    }
    res
      .writeHead(reply.status, { "cache-control": "no-store", "content-length": reply.body.length })
      .end(reply.body);
  } catch {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  }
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
    const proxy = httpServer((_req, res) =>
      res.writeHead(403, { connection: "close" }).end("HTTPS CONNECT required."),
    );
    proxy.on("connect", (req, client, head) => {
      const endpoint = req.url ?? "";
      if (
        !githubConnectHost(endpoint) ||
        req.headersDistinct.host?.length !== 1 ||
        req.headers.host !== endpoint ||
        head.length ||
        computer.signal.aborted
      ) {
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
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
