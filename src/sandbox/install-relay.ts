import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { bindSocketLifetime, requestGate } from "./socket-lease.js";
import type { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import type { GarGrant } from "../vault/types.js";

const emptyGarUser = "Basic " + Buffer.from("oauth2accesstoken:").toString("base64");
function acceptsAuth(req: IncomingMessage, host: string) {
  const values = req.headersDistinct.authorization;
  return (
    !values ||
    (host.endsWith("-python.pkg.dev") && values.length === 1 && values[0] === emptyGarUser)
  );
}
const refusedHeaders = [
  "proxy-authorization",
  "cookie",
  "range",
  "content-length",
  "transfer-encoding",
];
interface GarRelayOptions {
  roots: ReadonlySet<string>;
  leaf: { key: Buffer; cert: Buffer };
  signal: AbortSignal;
  beforeSend(): Promise<boolean>;
  download: GarGrant["download"];
}
function approvedSegments({ roots }: GarRelayOptions, req: IncomingMessage) {
  const path = req.url ?? "";
  const host = req.socket instanceof TLSSocket && req.socket.servername;
  if (
    !host ||
    req.headersDistinct.host?.length !== 1 ||
    (req.headers.host !== host && req.headers.host !== host + ":443") ||
    !acceptsAuth(req, host) ||
    refusedHeaders.some((name) => name in req.headers) ||
    !path.startsWith("/") ||
    /[?#\\\s]/.test(path)
  )
    return;
  const parts = path.slice(1).split("/");
  if (parts.length < 3 || !roots.has(`https://${host}/${parts[0]}/${parts[1]}`)) return;
  if (
    parts.some(
      (part) =>
        part === "." ||
        part === ".." ||
        (part.includes("%") && !/^@[a-z0-9._-]+%2[fF][a-z0-9._-]+$/.test(part)),
    )
  )
    return;
  return [host, ...parts];
}
function refuse(res: ServerResponse, status: number) {
  res
    .writeHead(status, { connection: "close", "cache-control": "no-store", "content-length": 0 })
    .end();
}
async function deliver(
  options: GarRelayOptions,
  method: "GET" | "HEAD",
  segments: string[],
  res: ServerResponse,
) {
  const closed = new AbortController();
  const release = () => closed.abort();
  res.once("close", release);
  const signal = AbortSignal.any([options.signal, closed.signal]);
  try {
    signal.throwIfAborted();
    const result = await options.download({
      segments,
      method,
      signal,
      beforeSend: options.beforeSend,
      start(contentType, length) {
        signal.throwIfAborted();
        res.setHeader("content-type", contentType);
        res.setHeader("cache-control", "no-store");
        if (length !== undefined) res.setHeader("content-length", length);
      },
      async write(chunk, lifetime) {
        lifetime.throwIfAborted();
        signal.throwIfAborted();
        if (!res.hasHeader("content-type") || method === "HEAD") throw Error("Unexpected GAR data");
        if (!res.write(chunk)) await once(res, "drain", { signal: lifetime });
      },
    });
    signal.throwIfAborted();
    if (result !== undefined) {
      if (res.headersSent || !Number.isInteger(result) || result < 400 || result > 599)
        throw Error("Invalid GAR reply");
      refuse(res, result);
    } else if (res.hasHeader("content-type")) res.end();
    else refuse(res, 502);
  } catch {
    if (res.headersSent) res.destroy();
    else refuse(res, 502);
  } finally {
    res.off("close", release);
  }
}
const drop = (_error: Error, socket: { destroy(): void }) => socket.destroy();
export function garRelay(options: GarRelayOptions) {
  const gate = requestGate();
  const tls = createServer({ ...options.leaf, minVersion: "TLSv1.2" }, (req, res) => {
    void (async () => {
      const segments = approvedSegments(options, req);
      const { method } = req;
      if (!segments || (method !== "GET" && method !== "HEAD")) return refuse(res, 403);
      if (!(await gate.enter())) {
        refuse(res, 503);
        return;
      }
      try {
        if (!res.destroyed) await deliver(options, method, segments, res);
      } finally {
        gate.leave();
      }
    })();
  });
  tls.on("clientError", drop);
  tls.on("tlsClientError", drop);
  return (socket: Socket) => {
    if (!bindSocketLifetime(socket, options.signal)) return;
    tls.emit("connection", socket);
  };
}
