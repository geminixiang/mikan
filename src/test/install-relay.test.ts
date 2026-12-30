import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { expect, onTestFinished, test, vi } from "vitest";
import { createRelayLeaf } from "../sandbox/github-leaf.js";
import { installRelay } from "../sandbox/install-relay.js";

const host = "us-central1-npm.pkg.dev";
const artifact = "/acme-lab-1234/internal/@acme/demo/-/demo-1.0.0.tgz";
type Download = Parameters<typeof installRelay>[0]["download"];
async function fixture(download: Download, budget = 1024, hostname = host) {
  const leaf = createRelayLeaf(hostname);
  const controller = new AbortController();
  let spent = 0;
  const server = net.createServer(
    installRelay({
      host: hostname,
      repository: ["acme-lab-1234", "internal"],
      leaf,
      signal: controller.signal,
      spend: (bytes) => (spent += bytes) <= budget,
      download,
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => {
    controller.abort();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  function request(path = artifact, init: https.RequestOptions = {}, body?: string) {
    return new Promise<{
      status?: number;
      headers: Record<string, unknown>;
      body: string;
      failed: boolean;
    }>((resolve) => {
      const req = https.request(
        {
          host: "127.0.0.1",
          port,
          servername: hostname,
          ca: leaf.cert,
          path,
          agent: false,
          ...init,
          headers: { host: hostname, ...init.headers },
        },
        (res) => {
          let text = "";
          res.on("data", (chunk: Buffer) => (text += chunk.toString()));
          res.on("end", () =>
            resolve({ status: res.statusCode, headers: res.headers, body: text, failed: false }),
          );
          res.on("error", () =>
            resolve({ status: res.statusCode, headers: res.headers, body: text, failed: true }),
          );
          res.on("aborted", () =>
            resolve({ status: res.statusCode, headers: res.headers, body: text, failed: true }),
          );
        },
      );
      req.on("error", () => resolve({ headers: {}, body: "", failed: true }));
      req.end(body);
    });
  }
  return { request, leaf, abort: () => controller.abort() };
}
const two: Download = async (_segments, write, signal) => {
  await write(Buffer.from("ab"), signal);
  await write(Buffer.from("cd"), signal);
};

test("the relay certificate names only the approved host and cannot sign", () => {
  const cert = new X509Certificate(createRelayLeaf(host).cert);
  expect(cert.subjectAltName).toBe("DNS:" + host);
  expect(cert.ca).toBe(false);
  expect(cert.checkHost("us-central1-python.pkg.dev")).toBeUndefined();
  expect(Date.parse(cert.validTo) - Date.now()).toBeLessThanOrEqual(86_400_000);
});

test("streams an approved artifact with the raw request path and no cache", async () => {
  const download = vi.fn(two);
  const f = await fixture(download);
  const reply = await f.request();
  expect(reply).toMatchObject({ status: 200, body: "abcd", failed: false });
  expect(reply.headers).toMatchObject({
    "content-type": "application/octet-stream",
    "cache-control": "no-store",
  });
  expect(download.mock.calls[0]?.[0]).toEqual([
    host,
    "acme-lab-1234",
    "internal",
    "@acme",
    "demo",
    "-",
    "demo-1.0.0.tgz",
  ]);
});

test.each([
  ["another repository on the approved host", "/acme-lab-1234/other/a/-/a-1.0.0.tgz", {}],
  ["another project", "/other-lab-1234/internal/a/-/a-1.0.0.tgz", {}],
  ["the repository root", "/acme-lab-1234/internal", {}],
  ["a query", artifact + "?alt=media", {}],
  ["another Host header", artifact, { headers: { host: "us-central1-python.pkg.dev" } }],
  ["another server name", artifact, { servername: "evil.example", rejectUnauthorized: false }],
  ["a HEAD", artifact, { method: "HEAD" }],
  ["a POST", artifact, { method: "POST" }],
  ["a request body", artifact, { headers: { "content-length": "1" } }],
  ["an Authorization header", artifact, { headers: { authorization: "Bearer guest" } }],
  ["a Cookie header", artifact, { headers: { cookie: "a=b" } }],
  ["a Range header", artifact, { headers: { range: "bytes=0-1" } }],
] as const)("refuses %s without asking the vault", async (_name, path, init) => {
  const download = vi.fn(two);
  const f = await fixture(download);
  const body = "headers" in init && "content-length" in init.headers ? "x" : undefined;
  const reply = await f.request(path, init, body);
  expect(reply.status).toBe(403);
  expect(reply.body).toBe("");
  expect(download).not.toHaveBeenCalled();
});

test("a refused download is a gateway error, not an empty success", async () => {
  const f = await fixture(async () => {
    throw Error("Download rejected");
  });
  expect(await f.request()).toMatchObject({ status: 502, body: "" });
});

test("a download that fails after its first chunk truncates the response", async () => {
  const f = await fixture(async (_segments, write, signal) => {
    await write(Buffer.from("ab"), signal);
    throw Error("Download retired");
  });
  const reply = await f.request();
  expect(reply.failed).toBe(true);
  expect("ab".startsWith(reply.body)).toBe(true);
});

test("the install byte budget stops a stream between chunks", async () => {
  const f = await fixture(two, 3);
  const reply = await f.request();
  expect(reply.failed).toBe(true);
  expect("ab".startsWith(reply.body)).toBe(true);
});

test("retiring the install closes its connections and reaches the download", async () => {
  let cancelled = false;
  let enter!: () => void;
  const entered = { promise: new Promise<void>((resolve) => (enter = resolve)) };
  const f = await fixture(async (_segments, write, signal) => {
    await write(Buffer.from("ab"), signal);
    enter();
    await once(signal, "abort");
    cancelled = true;
    signal.throwIfAborted();
  });
  const pending = f.request();
  await entered.promise;
  f.abort();
  expect((await pending).failed).toBe(true);
  expect(cancelled).toBe(true);
  expect((await f.request()).failed).toBe(true);
});

test("uv's username-only GAR placeholder never becomes a credential or crosses the relay", async () => {
  const download = vi.fn(two);
  const python = "us-central1-python.pkg.dev";
  const path = "/acme-lab-1234/internal/files/demo-1.0-py3-none-any.whl";
  const f = await fixture(download, 1024, python);
  const basic = (s: string) => "Basic " + Buffer.from(s).toString("base64");
  const allowed = basic("oauth2accesstoken:");
  for (const authorization of [
    basic("other:"),
    basic("oauth2accesstoken:invalid"),
    "Bearer invalid",
    [allowed, allowed],
  ]) {
    expect((await f.request(path, { headers: { Authorization: authorization } })).status).toBe(403);
  }
  expect(
    (await (await fixture(download)).request(artifact, { headers: { authorization: allowed } }))
      .status,
  ).toBe(403);
  expect(download).not.toHaveBeenCalled();
  expect((await f.request(path, { headers: { authorization: allowed } })).status).toBe(200);
  expect(download).toHaveBeenCalledOnce();
  expect(download.mock.calls[0]?.[0]).toEqual([python, ...path.slice(1).split("/")]);
});
