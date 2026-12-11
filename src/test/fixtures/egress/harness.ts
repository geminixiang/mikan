import https from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import { PassThrough } from "node:stream";
import tls from "node:tls";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEgressHost } from "../../../sandbox/egress/host.js";
import {
  createCertificateAuthority,
  issueServerCertificate,
  serveControl,
  type ApprovedOrigin,
  type SpoolLimits,
} from "../../../sandbox/egress/proxy.js";
import type {
  AuthorizeGitHubMutation,
  DispatchVerifiedGitHub,
  EgressHost,
  GitHubForwarder,
  GitHubMutationReceipt,
  IssueReadEffect,
  PinnedGitHubTransport,
  WorkStatus,
  GitHubResponse,
  LaunchSpec,
  MatchedGitHubFacts,
  MatchedGitHubRequest,
  SidecarProcess,
  WorkChannel,
  WorkEgress,
} from "../../../sandbox/egress/types.js";

export function pkt(line: string): string {
  return (Buffer.byteLength(line) + 4).toString(16).padStart(4, "0") + line;
}

export const ALICE_TOKEN = "gho_aliceSyntheticToken0123456789abcdefABCDEF";
export const BOB_TOKEN = "gho_bobSyntheticToken0123456789abcdefABCDEF00";
export const PRINCIPALS: Record<string, string> = { [ALICE_TOKEN]: "alice", [BOB_TOKEN]: "bob" };

interface UpstreamCall {
  host: string;
  method: string;
  path: string;
  principal: string | undefined;
  sawPlaceholder: boolean;
  headers: string[];
}

type UpstreamHandler = (request: IncomingMessage, response: ServerResponse, body: Buffer) => void;

function principalOf(authorization: string | undefined): string | undefined {
  if (!authorization) return undefined;
  const [scheme = "", value = ""] = authorization.split(" ");
  if (scheme === "Bearer") return PRINCIPALS[value];
  if (scheme === "Basic") {
    const [user, password = ""] = Buffer.from(value, "base64").toString().split(":");
    return user === "x-access-token" ? PRINCIPALS[password] : undefined;
  }
  return undefined;
}

export interface FakeUpstream {
  ca: string;
  calls: UpstreamCall[];
  ports: Record<string, number>;
  handlers: Map<string, UpstreamHandler>;
  close(): void;
}

export async function startFakeUpstream(hosts: string[]): Promise<FakeUpstream> {
  const authority = createCertificateAuthority("fake upstream test root");
  const calls: UpstreamCall[] = [];
  const handlers = new Map<string, UpstreamHandler>();
  const servers: https.Server[] = [];
  const ports: Record<string, number> = {};
  for (const host of hosts) {
    const server = https.createServer(
      issueServerCertificate(authority, host),
      (request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          const authorization = request.headers.authorization;
          calls.push({
            host,
            method: request.method ?? "",
            path: request.url ?? "",
            principal: principalOf(authorization),
            sawPlaceholder: JSON.stringify(request.headers).includes("placeholder"),
            headers: Object.keys(request.headers),
          });
          const handler = handlers.get(
            `${request.method} ${host}${(request.url ?? "").split("?")[0]}`,
          );
          if (handler) {
            handler(request, response, Buffer.concat(chunks));
            return;
          }
          const principal = principalOf(authorization) ?? null;
          const path = request.url ?? "";
          if (host !== "github.com") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ principal }));
            return;
          }
          const service = /service=(git-[a-z-]+)/.exec(path)?.[1];
          if (service) {
            response.writeHead(200, { "content-type": `application/x-${service}-advertisement` });
            response.end(pkt(`# service=${service}\n`) + "0000" + pkt(`principal ${principal}\n`));
          } else if (path.endsWith("/git-receive-pack")) {
            response.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
            response.end(pkt("unpack ok\n") + pkt("ok refs/heads/main\n") + "0000");
          } else {
            response.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
            response.end(pkt("NAK\n"));
          }
        });
      },
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    ports[host] = typeof address === "object" && address ? address.port : 0;
    servers.push(server);
  }
  return {
    ca: authority.certificate.pem,
    calls,
    ports,
    handlers,
    close: () => {
      for (const server of servers) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}

export interface TestEffect {
  kind: "read" | "mutation";
  request: MatchedGitHubRequest;
}

export interface Grant {
  version: string;
  token: string;
}

function authorizationFor(facts: MatchedGitHubFacts, token: string): string {
  return facts.kind === "git"
    ? `Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
    : `Bearer ${token}`;
}

export interface OpenedWork {
  channel: WorkChannel<TestEffect>;
  egress: WorkEgress;
}

export class TestWork {
  current = true;
  grant: Grant | undefined;
  liveVersion: string | undefined;
  allowMutations = true;
  resources: string[] | undefined;
  claims: MatchedGitHubFacts[] = [];
  outcomes: GitHubResponse["outcome"][] = [];
  dispatches = 0;
  lastRequest: MatchedGitHubRequest | undefined;

  constructor(token: string | undefined) {
    this.grant = token ? { version: "v1", token } : undefined;
    this.liveVersion = this.grant?.version;
  }

  revoke(): void {
    this.grant = undefined;
    this.liveVersion = undefined;
  }

  open(host: EgressHost<TestEffect>, container: string): OpenedWork {
    const workStatus: WorkStatus = () => (this.current ? "active" : "closed");
    const channel = host.workChannel(container, workStatus);
    const forwarder: GitHubForwarder<TestEffect> = channel.forwarder;
    const transport: PinnedGitHubTransport = channel.transport;
    const issueReadEffect: IssueReadEffect<TestEffect> = (request) => ({ kind: "read", request });
    const authorizeMutation: AuthorizeGitHubMutation = async (
      request: MatchedGitHubRequest,
    ): Promise<GitHubMutationReceipt> => {
      const facts = channel.describe(request);
      if (facts.effectClass !== "mutation") throw new Error("a read has no mutation receipt");
      this.claims.push(facts);
      if (!this.allowMutations) throw new Error("no receipt");
      return {
        dispatchOnce: async () => {
          const response = await forwarder.forward(request, { kind: "mutation", request });
          this.outcomes.push(response.outcome);
          return response;
        },
      };
    };
    const dispatch: DispatchVerifiedGitHub<TestEffect> = async (request, effect) => {
      this.dispatches += 1;
      this.lastRequest = request;
      const facts = channel.describe(request);
      if (effect.request !== request || effect.kind !== facts.effectClass) {
        throw new Error("effect does not match request");
      }
      if (this.resources && !this.resources.includes(facts.resource)) {
        throw new Error("resource is not enrolled");
      }
      const snapshot = this.grant;
      if (!snapshot || snapshot.version !== this.liveVersion) throw new Error("no current grant");
      return transport(request, authorizationFor(facts, snapshot.token));
    };
    return { channel, egress: channel.open({ issueReadEffect, authorizeMutation, dispatch }) };
  }
}

export interface Lease extends OpenedWork {
  spec: LaunchSpec;
}

export interface InProcessBroker {
  host: EgressHost<TestEffect>;
  lease(work: TestWork, container?: string): Promise<Lease>;
  attribute(localPort: number, uid: number): void;
  holders: Map<string, number[] | undefined>;
  liveUids: number[];
  candidates: number[];
  diagnostics: string[];
  sidecarTraffic: string[];
  launches: number;
}

export function inProcessBroker(
  upstream: FakeUpstream,
  capDrop: string[] = ["ALL"],
  spool: Partial<SpoolLimits> = {},
): InProcessBroker {
  const owners = new Map<number, number>();
  const waiters = new Map<number, (uid: number) => void>();
  const diagnostics: string[] = [];
  const sidecarTraffic: string[] = [];
  const directory = mkdtempSync(join(tmpdir(), "mikan-egress-spool-"));
  const ownerOf = (port: number): Promise<number> => {
    const known = owners.get(port);
    if (known !== undefined) return Promise.resolve(known);
    return new Promise((resolve) => waiters.set(port, resolve));
  };
  const host = createEgressHost<TestEffect>({
    engine: "test-engine",
    image: "test-image",
    upstreamCa: upstream.ca,
    diagnostics: (code) => diagnostics.push(code),
    processUids: async () => state.liveUids,
    candidateUid: () => state.candidates.shift() ?? 100_000 + Math.floor(Math.random() * 1e8),
    inspectContainer: async (container) => ({
      id: `id-${container}`,
      capDrop,
      capAdd: [],
      securityOpt: ["no-new-privileges"],
      privileged: false,
      networkMode: `mikan-sandbox-net-${container}`,
      pidMode: "",
      usernsMode: "",
    }),
    launchSidecar: async (): Promise<SidecarProcess> => {
      state.launches += 1;
      const input = new PassThrough();
      const output = new PassThrough();
      output.on("data", (chunk: Buffer) => sidecarTraffic.push(chunk.toString()));
      input.on("data", (chunk: Buffer) => sidecarTraffic.push(chunk.toString()));
      const exited = serveControl({
        input,
        output,
        spool: { directory, pushBytes: 64 * 1024, concurrentPushes: 1, ...spool },
        dial: (origin: ApprovedOrigin) => ({
          host: "127.0.0.1",
          port: upstream.ports[origin] ?? 1,
        }),
        attribution: {
          peer: async (socket) => {
            const port = socket.remotePort ?? 0;
            return { uid: await ownerOf(port), inode: String(port) };
          },
          holders: async (inode) =>
            state.holders.has(inode) ? state.holders.get(inode) : [owners.get(Number(inode)) ?? -1],
        },
      });
      return { input, output, exited, stop: () => input.end() };
    },
  });
  const state: InProcessBroker = {
    host,
    async lease(work: TestWork, container = "dm-alice"): Promise<Lease> {
      const opened = work.open(host, container);
      const route = await opened.egress.attach();
      return { ...opened, spec: host.launchSpec(route) };
    },
    attribute(localPort: number, uid: number): void {
      owners.set(localPort, uid);
      waiters.get(localPort)?.(uid);
      waiters.delete(localPort);
    },
    holders: new Map(),
    liveUids: [],
    candidates: [],
    diagnostics,
    sidecarTraffic,
    launches: 0,
  };
  return state;
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  complete: boolean;
}

function readHead(
  socket: net.Socket | tls.TLSSocket,
  buffered: { data: Buffer },
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const check = () => {
      const end = buffered.data.indexOf("\r\n\r\n");
      if (end < 0) return false;
      const head = buffered.data.subarray(0, end).toString();
      buffered.data = buffered.data.subarray(end + 4);
      socket.off("data", onData);
      socket.off("close", onClose);
      resolve(head);
      return true;
    };
    const onData = (chunk: Buffer) => {
      buffered.data = Buffer.concat([buffered.data, chunk]);
      check();
    };
    const onClose = () => {
      socket.off("data", onData);
      resolve(undefined);
    };
    if (check()) return;
    if (socket.destroyed) {
      resolve(undefined);
      return;
    }
    socket.on("data", onData);
    socket.once("close", onClose);
  });
}

function readBody(
  socket: tls.TLSSocket,
  buffered: { data: Buffer },
  length: number,
): Promise<{ body: Buffer; complete: boolean }> {
  return new Promise((resolve) => {
    const finish = (complete: boolean) => {
      socket.off("data", onData);
      socket.off("close", onClose);
      const body = buffered.data.subarray(0, length);
      buffered.data = buffered.data.subarray(length);
      resolve({ body, complete });
    };
    const onData = (chunk: Buffer) => {
      buffered.data = Buffer.concat([buffered.data, chunk]);
      if (buffered.data.length >= length) finish(true);
    };
    const onClose = () => finish(false);
    if (buffered.data.length >= length || socket.destroyed) {
      finish(buffered.data.length >= length);
      return;
    }
    socket.on("data", onData);
    socket.once("close", onClose);
  });
}

async function readLine(
  socket: tls.TLSSocket,
  buffered: { data: Buffer },
): Promise<string | undefined> {
  for (;;) {
    const end = buffered.data.indexOf("\r\n");
    if (end >= 0) {
      const line = buffered.data.subarray(0, end).toString();
      buffered.data = buffered.data.subarray(end + 2);
      return line;
    }
    const more = await readBody(socket, buffered, buffered.data.length + 1);
    if (!more.complete) return undefined;
    buffered.data = Buffer.concat([more.body, buffered.data]);
  }
}

export interface Tunnel {
  status: number;
  localPort: number;
  send(request: GuestRequest): Promise<RawResponse>;
  close(): void;
}

interface GuestRequest {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
  host?: string;
}

export interface TunnelOptions {
  harness: InProcessBroker;
  port: number;
  uid: number;
  target: string;
  ca: string;
  servername?: string;
}

export async function openTunnel(options: TunnelOptions): Promise<Tunnel> {
  const raw = net.connect(options.port, "127.0.0.1");
  raw.on("error", () => undefined);
  await new Promise<void>((resolve) => {
    raw.once("connect", () => resolve());
    raw.once("close", () => resolve());
  });
  if (!raw.localPort || raw.destroyed)
    return {
      status: 0,
      localPort: 0,
      send: () => Promise.reject(new Error("refused")),
      close: () => undefined,
    };
  options.harness.attribute(raw.localPort, options.uid);
  raw.write(`CONNECT ${options.target} HTTP/1.1\r\nHost: ${options.target}\r\n\r\n`);
  const head = await readHead(raw, { data: Buffer.alloc(0) });
  const status = Number(head?.split(" ")[1] ?? 0);
  const localPort = raw.localPort;
  const failed: Tunnel = {
    status,
    localPort,
    send: () => Promise.reject(new Error("tunnel was not established")),
    close: () => raw.destroy(),
  };
  if (status !== 200) return failed;
  const origin = options.target.split(":")[0] ?? "";
  const secure = tls.connect({
    socket: raw,
    servername: options.servername ?? origin,
    ca: options.ca,
    checkServerIdentity: options.servername ? () => undefined : tls.checkServerIdentity,
  });
  secure.on("error", () => undefined);
  await new Promise<void>((resolve, reject) => {
    secure.once("secureConnect", () => resolve());
    secure.once("error", reject);
  });
  const buffered = { data: Buffer.alloc(0) };
  return {
    status,
    localPort,
    async send(request: GuestRequest): Promise<RawResponse> {
      const body = request.body ?? "";
      const headers = {
        host: request.host ?? origin,
        "content-length": String(Buffer.byteLength(body)),
        ...request.headers,
      };
      const lines = Object.entries(headers)
        .filter(([, value]) => value !== "")
        .map(([name, value]) => `${name}: ${value}`);
      secure.write(
        `${request.method} ${request.path} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n${body}`,
      );
      const responseHead = await readHead(secure, buffered);
      if (!responseHead) return { status: 0, headers: {}, body: "", complete: false };
      const [statusLine = "", ...headerLines] = responseHead.split("\r\n");
      const parsed: Record<string, string> = {};
      for (const line of headerLines) {
        const separator = line.indexOf(":");
        parsed[line.slice(0, separator).toLowerCase()] = line.slice(separator + 1).trim();
      }
      const code = Number(statusLine.split(" ")[1]);
      if (parsed["transfer-encoding"] !== "chunked") {
        const result = await readBody(secure, buffered, Number(parsed["content-length"] ?? 0));
        return {
          status: code,
          headers: parsed,
          body: result.body.toString(),
          complete: result.complete,
        };
      }
      const chunks: Buffer[] = [];
      for (;;) {
        const sizeLine = await readLine(secure, buffered);
        const size = sizeLine === undefined ? Number.NaN : Number.parseInt(sizeLine, 16);
        if (Number.isNaN(size))
          return {
            status: code,
            headers: parsed,
            body: Buffer.concat(chunks).toString(),
            complete: false,
          };
        const chunk = await readBody(secure, buffered, size + 2);
        chunks.push(chunk.body.subarray(0, size));
        if (!chunk.complete)
          return {
            status: code,
            headers: parsed,
            body: Buffer.concat(chunks).toString(),
            complete: false,
          };
        if (size === 0)
          return {
            status: code,
            headers: parsed,
            body: Buffer.concat(chunks).toString(),
            complete: true,
          };
      }
    },
    close: () => secure.destroy(),
  };
}
