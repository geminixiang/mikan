import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
export async function upstreamWitness(ip: string, virtual = false) {
  if (
    !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip) ||
    !Object.values(networkInterfaces())
      .flat()
      .some((a) => a?.family === "IPv4" && a.address === ip)
  )
    throw Error("Fixture needs an assigned private IPv4 address");
  const dir = mkdtempSync(join(tmpdir(), "oc-fixture-tls-")),
    ca = join(dir, "ca.pem"),
    key = join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      ca,
      "-subj",
      "/CN=oc-fixture",
      "-addext",
      `subjectAltName=IP:${ip}`,
    ],
    { stdio: "ignore" },
  );
  const accounts = new Map<string, string>(),
    calls: string[] = [];
  const server = createServer(
    { key: readFileSync(key), cert: readFileSync(ca) },
    async (req, res) => {
      if (req.socket.remoteAddress !== ip || req.url !== "/mcp" || req.method !== "POST") {
        res.writeHead(403).end();
        return;
      }
      const who =
        virtual && req.headers["x-fixture"] === undefined
          ? "virtual"
          : accounts.get(String(req.headers["x-fixture"]));
      if (!who) {
        res.writeHead(401).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const b of req) chunks.push(Buffer.from(b));
      const rpc = JSON.parse(Buffer.concat(chunks).toString());
      if (rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const tool = (name: string) => ({
        name,
        description: "fixture",
        inputSchema: { type: "object", properties: {} },
      });
      let result;
      if (rpc.method === "initialize")
        result = {
          protocolVersion: rpc.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      else if (rpc.method === "tools/list")
        result = { tools: [tool("read"), tool("other"), tool("publish")] };
      else if (rpc.method === "tools/call") {
        calls.push(`${who}:${rpc.params.name}`);
        result = { content: [{ type: "text", text: who }], structuredContent: { who } };
      } else {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    },
  );
  server.listen(0, ip);
  await once(server, "listening");
  return {
    ca,
    url: `https://${ip}:${(server.address() as AddressInfo).port}/mcp`,
    calls,
    credential(owner: string) {
      const secret = randomUUID();
      accounts.set(secret, owner);
      return secret;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
