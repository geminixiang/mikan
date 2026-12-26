import fs from "node:fs";
import https from "node:https";
const hosts = new Set(["us-central1-python.pkg.dev", "us-central1-npm.pkg.dev"]);
export function tunnel(server, handle, metrics) {
  const servers = new Map();
  for (const name of hosts) {
    const tls = https.createServer(
      {
        key: fs.readFileSync(import.meta.dirname + "/private.key"),
        cert: fs.readFileSync(import.meta.dirname + "/private.crt"),
        minVersion: "TLSv1.2",
      },
      (r, res) => {
        if (r.socket.servername !== name || ![name, name + ":443"].includes(r.headers.host)) {
          res.writeHead(403).end();
          return;
        }
        handle(r, res);
      },
    );
    tls.on("tlsClientError", (_, s) => s.destroy());
    tls.on("clientError", (_, s) => s.destroy());
    servers.set(name + ":443", tls);
  }
  server.on("connect", (req, socket, head) => {
    const c = metrics();
    c.connect++;
    if (req.headers.authorization || req.headers["proxy-authorization"] || req.headers.cookie) {
      c.auth++;
      socket.destroy();
      return;
    }
    const tls = servers.get(req.url);
    if (!tls) c.unknown++;
    socket.on("error", () => socket.destroy());
    if (!tls || head.length) {
      socket.destroy();
      return;
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    tls.emit("connection", socket);
  });
}
