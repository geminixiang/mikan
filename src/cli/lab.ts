import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openGithubComputer } from "../sandbox/github-computer.js";
import { errorMessage, isRecord } from "../unknown-values.js";
import { cliCommand, commandExitCode } from "./arg-grammar.js";

type Actor = "alice" | "bob";

function actor(value: unknown): Actor {
  if (value === "alice" || value === "bob") return value;
  throw Error("Choose a synthetic user: alice or bob");
}

function localUser(name: Actor) {
  const admission = new AbortController();
  const grant = new AbortController();
  const computer = openGithubComputer({
    instance: name,
    observe: async () => name,
    owner: {
      signal: admission.signal,
      current: () => !admission.signal.aborted,
      grant: async () => ({
        signal: grant.signal,
        current: () => !grant.signal.aborted,
        api: async () => ({ status: 200, body: Buffer.from(name) }),
      }),
    },
  });
  return { admission, grant, computer };
}

async function serve() {
  const directory = mkdtempSync(join(tmpdir(), "mikan-lab-"));
  const socket = join(directory, "lab.sock");
  const users = { alice: localUser("alice"), bob: localUser("bob") };
  const sessions = new Map<string, { owner: Actor; messages: string[] }>();
  async function dispatch(input: unknown) {
    if (!isRecord(input)) throw Error("Invalid lab request");
    const owner = actor(input.actor);
    const user = users[owner];
    if (input.action === "revoke") {
      user.admission.abort();
      user.grant.abort();
      return { revoked: owner };
    }
    if (user.admission.signal.aborted) throw Error("Lab user access revoked");
    if (input.action === "open") {
      const session = randomUUID();
      sessions.set(session, { owner, messages: [] });
      return { session };
    }
    if (input.action === "forget") {
      user.grant.abort();
      return { forgotten: owner };
    }
    const session = typeof input.session === "string" ? sessions.get(input.session) : undefined;
    if (session?.owner !== owner) throw Error("Session unavailable");
    if (input.action === "attach") return { messages: session.messages };
    if (input.action === "send" && typeof input.text === "string" && input.text.trim()) {
      session.messages.push(input.text);
      return { accepted: true };
    }
    if (input.action === "github") {
      const result = await user.computer.dispatch({
        connect: "api.github.com:443",
        sni: "api.github.com",
        authority: "api.github.com",
        path: "/user",
        method: "GET",
        body: Buffer.alloc(0),
      });
      return { status: result.status, body: result.body.toString() };
    }
    throw Error("Invalid lab request");
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/") throw Error("Invalid lab request");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16_384) throw Error("Lab request is too large");
      }
      const result = await dispatch(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      res
        .writeHead(400, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: errorMessage(error) }));
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    console.log(JSON.stringify({ socket }));
    await new Promise<void>((resolve) => {
      const stop = () => {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        server.close(() => resolve());
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  } finally {
    for (const user of Object.values(users)) await user.computer.retire();
    rmSync(directory, { recursive: true, force: true });
  }
}

function call(socketPath: string, body: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: "/", method: "POST" }, async (res) => {
      try {
        let text = "";
        for await (const chunk of res) text += chunk;
        const data: unknown = JSON.parse(text);
        if (res.statusCode !== 200)
          throw Error(
            isRecord(data) && typeof data.error === "string" ? data.error : "Lab request failed",
          );
        resolve(data);
      } catch (error) {
        reject(error);
      }
    });
    req.once("error", reject);
    req.setTimeout(5_000, () => req.destroy(Error("Lab request timed out")));
    req.end(JSON.stringify(body));
  });
}

export async function runLabCommand(args: string[]): Promise<number> {
  const command = cliCommand("mikan lab")
    .description("Run a disposable, local-only multiuser development lab")
    .showHelpAfterError()
    .option("--socket <path>", "Socket reported by lab start")
    .option("--as <user>", "Synthetic user (alice or bob)");
  const submit = async (action: string, session?: string, text?: string) => {
    const options = command.opts<{ as?: string; socket?: string }>();
    if (!options.socket) throw Error("Pass --socket from lab start");
    return call(options.socket, { action, actor: actor(options.as), session, text });
  };
  command.command("start").description("Start a disposable lab in the foreground").action(serve);
  command
    .command("open")
    .description("Open a private fixture session")
    .action(async () => {
      console.log(JSON.stringify(await submit("open")));
    });
  command
    .command("send <session> <text>")
    .description("Submit a fixture message")
    .action(async (session, text) => {
      console.log(JSON.stringify(await submit("send", session, text)));
    });
  command
    .command("attach <session>")
    .description("Read a fixture transcript")
    .option("--follow", "Follow new messages until disconnected")
    .action(async (session, options) => {
      let seen = 0;
      do {
        const result = await submit("attach", session);
        if (!isRecord(result) || !Array.isArray(result.messages))
          throw Error("Invalid lab transcript");
        for (const message of result.messages.slice(seen)) console.log(message);
        seen = result.messages.length;
        if (options.follow) await delay(100);
      } while (options.follow);
    });
  command
    .command("github <session>")
    .description("Exercise the personal GitHub egress broker with a synthetic upstream")
    .action(async (session) => {
      console.log(JSON.stringify(await submit("github", session)));
    });
  for (const action of ["forget", "revoke"] as const) {
    command
      .command(action)
      .description(
        action === "forget" ? "Retire the user's synthetic grant" : "Revoke the user's lab access",
      )
      .action(async () => console.log(JSON.stringify(await submit(action))));
  }
  try {
    await command.parseAsync(args, { from: "user" });
    return 0;
  } catch (error) {
    if (error instanceof Error && error.name === "CommanderError")
      return commandExitCode(error, command);
    console.error(errorMessage(error));
    return 1;
  }
}
