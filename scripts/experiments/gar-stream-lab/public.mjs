import https from "node:https";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { createHash } from "node:crypto";
const pub = "127.0.0.2:18783",
  wheel = "/files/transitonly-1.0.0-py3-none-any.whl",
  name = "@synthetic/transitonly",
  tarball = "/" + name + "/-/transitonly-1.0.0.tgz";
const tgz = fs.readFileSync("public.tgz"),
  whl = fs.readFileSync("public.whl");
const integrity = "sha512-" + createHash("sha512").update(tgz).digest("base64");
const sha = createHash("sha256").update(whl).digest("hex");
const metadata = JSON.stringify({
  name,
  "dist-tags": { latest: "1.0.0" },
  versions: {
    "1.0.0": { name, version: "1.0.0", dist: { tarball: "https://" + pub + tarball, integrity } },
  },
});
const html = `<html><body><a href="${wheel}#sha256=${sha}">${wheel.slice(7)}</a></body></html>`;
const entries = new Map([
  [wheel, whl],
  [tarball, tgz],
  ["/simple/transitonly/", html],
  ["/@synthetic%2ftransitonly", metadata],
  ["/@synthetic%2Ftransitonly", metadata],
]);
const base = import.meta.dirname + "/";
const metrics = {
  publicRequests: 0,
  publicIndex: 0,
  publicBinary: 0,
  publicDenied: 0,
  publicAuth: 0,
  publicTls: 0,
};
const server = https.createServer(
  {
    key: fs.readFileSync(base + "public.key"),
    cert: fs.readFileSync(base + "public.crt"),
    minVersion: "TLSv1.2",
  },
  (req, res) => {
    const deny = (status = 403) => res.writeHead(status).end();
    metrics.publicRequests++;
    if (req.headers.authorization || req.headers.cookie || req.headers["proxy-authorization"]) {
      metrics.publicAuth++;
      return deny();
    }
    const item = entries.get(req.url);
    if (req.headers.host !== pub || !item) {
      metrics.publicDenied++;
      return deny();
    }
    if (req.method === "HEAD") return deny(405);
    if (req.method !== "GET") return deny();
    if (Buffer.isBuffer(item)) metrics.publicBinary++;
    else metrics.publicIndex++;
    const type = Buffer.isBuffer(item)
      ? "application/octet-stream"
      : item === html
        ? "text/html"
        : "application/json";
    res
      .writeHead(200, { "content-type": type, "content-length": Buffer.byteLength(item) })
      .end(item);
  },
);
server.on("tlsClientError", (_, s) => s.destroy());
server.on("secureConnection", () => metrics.publicTls++);
const guest = `const net=require('node:net'),lines=require('node:readline').createInterface({input:process.stdin});let seq=0;const streams=new Map();
net.createServer(s=>{const n=++seq;streams.set(n,s);const emit=x=>process.stdout.write(n+' '+x+'\\n');emit('+');s.on('data',b=>emit(b.toString('base64')));s.on('error',()=>s.destroy());s.on('close',()=>{streams.delete(n);emit('-')})}).listen(18783,'127.0.0.2',()=>process.stderr.write('ready'));
lines.on('line',l=>{const [n,b]=l.split(' ');const s=streams.get(+n);if(s)b==='-'?s.end():s.write(Buffer.from(b,'base64'))});lines.on('close',()=>process.exit(0));`;
const child = spawn(
  "docker",
  ["--context", process.argv[3], "exec", "-i", process.argv[2], "node", "-e", guest],
  { stdio: "pipe" },
);
child.stdin.on("error", () => {});
child.stderr.once("data", (b) => process.send({ ready: b.toString() === "ready" }));
const sockets = new Map();
let buf = "";
child.stdout.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const [n, v] = buf.slice(0, i).split(" ");
    buf = buf.slice(i + 1);
    if (v === "+") {
      const s = new Duplex({
        read() {},
        write(b, _, done) {
          child.stdin.write(n + " " + b.toString("base64") + "\n", done);
        },
        destroy(err, done) {
          sockets.delete(n);
          child.stdin.write(n + " -\n");
          done();
        },
      });
      s.on("error", () => {});
      sockets.set(n, s);
      server.emit("connection", s);
    } else if (v === "-") {
      sockets.get(n)?.destroy();
    } else sockets.get(n)?.push(Buffer.from(v, "base64"));
  }
});
process.on("message", (msg) => {
  if (msg === "stop") {
    child.stdin.end();
    process.disconnect();
  } else process.send(metrics);
});
process.on("disconnect", () => child.stdin.end());
child.on("exit", () => process.exit(0));
