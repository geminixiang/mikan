const net = require("node:net"),
  tls = require("node:tls"),
  fs = require("node:fs");
const s = net.connect(17443, "127.0.0.1", () =>
  s.write("CONNECT api.github.com:443 HTTP/1.1\r\nHost: api.github.com:443\r\n\r\n"),
);
s.once("data", () => {
  const t = tls.connect({
    socket: s,
    servername: "api.github.com",
    ca: fs.readFileSync("/tmp/test-ca"),
  });
  const get = () => t.write("GET /user HTTP/1.1\r\nHost: api.github.com\r\n\r\n");
  t.on("secureConnect", get);
  let first = true,
    body = "";
  t.on("data", (b) => {
    body += b.toString();
    if (first && body.includes("owner-A")) {
      first = false;
      body = "";
      process.stdout.write("ready");
    } else if (!first && body.includes("owner-A")) process.exit(9);
  });
  process.stdin.once("data", () => {
    if (t.destroyed) process.exit(8);
    process.stdout.write("same-socket");
    get();
  });
  t.on("close", () => process.exit(0));
  t.on("error", (error) => {
    if (first) process.stderr.write(`initial TLS: ${error.code ?? error.name}\n`);
  });
});
