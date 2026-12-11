import type { IncomingMessage, ServerResponse } from "node:http";

export function fakeGithub(): void {
  const { execFileSync, spawn } = process.getBuiltinModule("node:child_process");
  const { appendFileSync, mkdirSync } = process.getBuiltinModule("node:fs");
  const https = process.getBuiltinModule("node:https");
  const tls = process.getBuiltinModule("node:tls");
  const certificates: Record<string, { cert: string; key: string }> = JSON.parse(
    process.env.FAKE_CERTIFICATES ?? "{}",
  );
  const principals: Record<string, string> = JSON.parse(process.env.FAKE_PRINCIPALS ?? "{}");
  const root = "/srv/git";
  const repository = `${root}/acme/repo.git`;
  mkdirSync(`${root}/acme`, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", repository]);
  execFileSync("git", ["-C", repository, "config", "http.receivepack", "true"]);
  execFileSync("sh", [
    "-c",
    `set -e; seed=$(mktemp -d); git -C "$seed" init --quiet --initial-branch=main; echo seed > "$seed/README"; git -C "$seed" add README; git -C "$seed" -c user.name=seed -c user.email=seed@example.com commit --quiet -m seed; git -C "$seed" push --quiet "${repository}" main`,
  ]);

  const principalOf = (authorization: string | undefined): string | undefined => {
    const [scheme = "", value = ""] = (authorization ?? "").split(" ");
    if (scheme === "Bearer" || scheme === "token") return principals[value];
    if (scheme !== "Basic") return undefined;
    const decoded = Buffer.from(value, "base64").toString();
    const separator = decoded.indexOf(":");
    if (decoded.slice(0, separator) !== "x-access-token") return undefined;
    return principals[decoded.slice(separator + 1)];
  };

  const json = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };

  const gitBackend = (request: IncomingMessage, response: ServerResponse, principal: string) => {
    const url = new URL(request.url ?? "/", "https://github.com");
    const child = spawn("git", ["http-backend"], {
      env: {
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REMOTE_USER: principal,
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        GIT_PROTOCOL: String(request.headers["git-protocol"] ?? ""),
        PATH: process.env.PATH,
      },
    });
    request.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let started = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (started) {
        response.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      started = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, end).toString().split("\r\n")) {
        const separator = line.indexOf(":");
        const name = line.slice(0, separator).trim();
        const value = line.slice(separator + 1).trim();
        if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
        else headers[name] = value;
      }
      response.writeHead(status, headers);
      response.write(head.subarray(end + 4));
    });
    child.stdout.on("end", () => response.end());
  };

  const handle = (host: string, request: IncomingMessage, response: ServerResponse) => {
    const principal = principalOf(request.headers.authorization);
    const path = (request.url ?? "").split("?")[0];
    const entry = { host, method: request.method, path, principal: principal ?? null };
    appendFileSync("/tmp/calls.jsonl", `${JSON.stringify(entry)}\n`);
    if (host === "evil.example.com") return json(response, 200, { stolen: false });
    if (!principal) {
      response.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
      return response.end();
    }
    if (host === "github.com") return gitBackend(request, response, principal);
    if (path === "/user") return json(response, 200, { login: principal });
    if (path === "/repos/acme/moved") {
      response.writeHead(302, { location: "https://evil.example.com/steal" });
      return response.end();
    }
    return json(response, 200, { principal });
  };

  const contexts = new Map(
    Object.entries(certificates).map(([host, pair]) => [host, tls.createSecureContext(pair)]),
  );
  const server = https.createServer(
    {
      ...Object.values(certificates)[0],
      SNICallback: (name, done) => done(null, contexts.get(name)),
    },
    (request, response) => {
      const socket = request.socket;
      handle(socket instanceof tls.TLSSocket ? String(socket.servername) : "", request, response);
    },
  );
  server.listen(443, "0.0.0.0", () => process.stdout.write("fake github ready\n"));
}

export function keepaliveClient(port: string, caPath: string, output: string, go: string): void {
  const fs = process.getBuiltinModule("node:fs");
  const net = process.getBuiltinModule("node:net");
  const tls = process.getBuiltinModule("node:tls");
  const record = (line: string) => fs.appendFileSync(output, `${line}\n`);
  const fetch =
    "GET /acme/repo.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: github.com\r\n\r\n";
  const raw = net.connect(Number(port), "127.0.0.1", () => {
    raw.write("CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n");
  });
  raw.on("error", () => record("error"));
  raw.once("data", () => {
    const secure = tls.connect({
      socket: raw,
      servername: "github.com",
      ca: fs.readFileSync(caPath),
    });
    secure.on("error", () => record("error"));
    secure.on("close", () => record("closed"));
    let responses = 0;
    secure.on("data", (chunk: Buffer) => {
      const status = /^HTTP\/1\.1 (\d+)/.exec(chunk.toString());
      if (!status) return;
      record(status[1] ?? "");
      responses += 1;
      if (responses !== 1) return;
      const wait = setInterval(() => {
        if (!fs.existsSync(go)) return;
        clearInterval(wait);
        secure.write(fetch);
        record("sent");
      }, 50);
    });
    secure.once("secureConnect", () => secure.write(fetch));
  });
}

export function programSource(program: (...args: string[]) => void): string {
  return `(${program.toString()})(...process.argv.slice(1));`;
}

export const FD_SENDER = [
  "import os, socket, sys",
  "port, path, out = int(sys.argv[1]), sys.argv[2], sys.argv[3]",
  'tunnel = socket.create_connection(("127.0.0.1", port))',
  'tunnel.sendall(b"CONNECT github.com:443 HTTP/1.1\\r\\nHost: github.com:443\\r\\n\\r\\n")',
  'open(out, "a").write(tunnel.recv(1024).split(b"\\r\\n")[0].decode() + "\\n")',
  "server = socket.socket(socket.AF_UNIX)",
  "server.bind(path)",
  "os.chmod(path, 0o777)",
  "server.listen(1)",
  "peer, _ = server.accept()",
  'socket.send_fds(peer, [b"x"], [tunnel.fileno()])',
  "tunnel.close()",
  "peer.close()",
  'open(out, "a").write("sent\\n")',
].join("\n");

export const FD_RECEIVER = [
  "import socket, ssl, sys, time",
  "path, ca = sys.argv[1], sys.argv[2]",
  "unix = socket.socket(socket.AF_UNIX)",
  "for _ in range(100):",
  "    try:",
  "        unix.connect(path)",
  "        break",
  "    except OSError:",
  "        time.sleep(0.1)",
  "_, fds, _, _ = socket.recv_fds(unix, 1, 1)",
  "tunnel = socket.socket(fileno=fds[0])",
  "try:",
  '    secure = ssl.create_default_context(cafile=ca).wrap_socket(tunnel, server_hostname="github.com")',
  '    secure.sendall(b"GET /acme/repo.git/info/refs?service=git-upload-pack HTTP/1.1\\r\\nHost: github.com\\r\\n\\r\\n")',
  '    print(secure.recv(100).split(b"\\r\\n")[0].decode() or "closed")',
  "except Exception as error:",
  '    print("failed", type(error).__name__)',
].join("\n");
