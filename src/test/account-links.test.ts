import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";

import { DockerContainerManager } from "../sandbox/provisioner.js";
import { ActorExecutionResolver } from "../sandbox/workspace-launch.js";
import { TEST_CONTEXT } from "./tool-api.js";
import type { ReceiptRun } from "../runtime/types.js";
import { join } from "node:path";
import { expect, test, onTestFinished, vi } from "vitest";
import { startTurnJournal } from "../runtime/turn-journal.js";
import { installSessionStorage } from "../sessions/session-store.js";
import { storedOfficeRecords } from "../office/scope.js";
import { materializeWorkspace } from "../office/projection.js";
import { createWorkspace } from "./workspace-fixture.js";
import { identityFixture } from "./identity-fixture.js";
import { mountLiveReceipts } from "../runtime/live-receipts.js";
import type { EdgeFacts, VerifiedInteraction } from "../identity/types.js";

const slack = {
  office: { platform: "slack", conversationId: "D1" },
  installation: "T1",
  user: "U1",
  peer: "U1",
} as const;
const telegram = {
  office: { platform: "telegram", conversationId: "123" },
  installation: "bot",
  user: "123",
  peer: "123",
} as const;
function fixture(planPrivateReply?: (platform: string, text: string) => string[]) {
  const root = mkdtempSync(join(homedir(), ".mikan-account-"));
  const workspace = createWorkspace({ root: join(root, "work"), stateDir: join(root, "state") });
  const issuer = identityFixture();
  const boot = () =>
    startTurnJournal(
      join(root, "journal.sqlite"),
      storedOfficeRecords(workspace.stateDir, installSessionStorage, workspace),
      undefined,
      undefined,
      { planPrivateReply },
    );
  let journal = boot();
  let enabled: true | undefined = true;
  onTestFinished(() => {
    journal.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  const queued: (() => Promise<void>)[] = [];
  const inputs: string[][] = [];
  const plans: ReturnType<typeof materializeWorkspace>[] = [];
  async function message(
    facts: Partial<EdgeFacts>,
    text: string,
    execute?: (scope: ReceiptRun) => Promise<void>,
    download?: () => Promise<readonly { name: string; workspaceFile: string }[]>,
    personalFiles?: readonly import("../office/types.js").IncomingAttachment[],
  ) {
    const actual = issuer.interaction({ occurrence: randomUUID(), ...facts });
    let handle: ((actual: VerifiedInteraction) => Promise<void>) | undefined;
    let answer: string | undefined;
    let executeTurn: (() => Promise<void>) | undefined;
    await mountLiveReceipts({
      ...issuer.identity,
      journal,
      personalComputers: enabled,
      source: {
        install(fn) {
          handle = fn;
        },
        evidence: issuer.evidence,
        delivery: (h) =>
          h === actual
            ? {
                text,
                thread: null,
                hasAttachments: !!download || !!personalFiles,
                personalFiles,
                nativeComputerControl: true,
                materialize: download ?? (async () => []),
                reply: async (s) => {
                  answer = s;
                },
              }
            : undefined,
      },
      queue(fn) {
        if (execute) executeTurn = fn;
        else queued.push(fn);
      },
      consume: async (input, run) => {
        inputs.push(input.attachments.map((a) => a.workspaceFile));
        plans.push(materializeWorkspace(run.workspaceProjection()));
        await execute?.(run);
        return undefined;
      },
    });
    if (!handle) throw Error("not installed");
    await handle(actual);
    if (executeTurn) await executeTurn();
    return answer;
  }
  async function link() {
    const offer = await message(slack, "/computer link");
    expect(offer).toMatch(/^!computer join /);
    const accept = await message(telegram, String(offer));
    expect(accept).toMatch(/^!computer confirm /);
    return String(accept);
  }
  return {
    workspace,
    inputs,
    message,
    link,
    queued,
    plans,
    disable() {
      enabled = undefined;
    },
    restart() {
      journal.close();
      journal = boot();
      return journal;
    },
  };
}

test("two verified private endpoints confirm once; only future work shares the computer after restart", async () => {
  const f = fixture();
  await f.message(telegram, "before");
  const confirm = await f.link();
  expect(await f.message(telegram, confirm)).toBe("Computer request refused.");
  expect(await f.message(slack, confirm)).toBe("Computer linked.");
  expect(await f.message(slack, confirm)).toBe("Computer request refused.");
  expect(f.queued).toHaveLength(1);
  await f.queued[0]!();
  expect(f.plans[0]?.computerId).toBeUndefined();
  f.restart();
  for (const actor of [slack, telegram, { ...slack, installation: "other" }]) {
    await f.message(actor, "work");
    await f.queued.at(-1)!();
  }
  expect(f.plans[1]?.computerId).toBeTruthy();
  expect(f.plans[2]?.computerId).toBe(f.plans[1]?.computerId);
  expect(f.plans[3]?.computerId).toBeUndefined();
});

test("revocation blocks queued and recovered work even if the same endpoints reconnect", async () => {
  const f = fixture();
  expect(await f.message(slack, await f.link())).toBe("Computer linked.");
  await f.message(telegram, "queued");
  await f.message(slack, "keep");
  expect(await f.message(telegram, "/computer unlink")).toBe("Computer link cancelled.");
  expect(await f.message(slack, await f.link())).toBe("Computer linked.");
  await f.queued[0]!();
  expect(f.plans).toHaveLength(0);
  const recovered = f.restart().recover();
  expect(recovered.map((w) => w.anchor.platform)).toEqual(["slack"]);
  const id = await recovered[0]!.withOffice(
    (scope) => materializeWorkspace(scope.workspaceProjection()).computerId,
  );
  await f.message(telegram, "new");
  await f.queued.at(-1)!();
  expect(id).toBeTruthy();
  expect(f.plans[0]?.computerId).toBe(id);
});

test("an expired invitation or confirmation cannot link, and a replay cannot rotate a request", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
  const f = fixture();
  expect(await f.message(slack, "!computer")).toContain("5-minute");
  const event = { ...slack, occurrence: "one" };
  const offer = await f.message(event, "/computer link");
  expect(await f.message(event, "/computer link")).toBe("Computer request refused.");
  now.mockReturnValue(1700000300000);
  expect(await f.message(telegram, String(offer))).toBe("Computer request refused.");
  const fresh = await f.message(slack, "!computer link");
  now.mockReturnValue(1700000599999);
  const confirm = String(await f.message(telegram, String(fresh)));
  expect(confirm).toMatch(/^!computer confirm /);
  now.mockReturnValue(1700000600000);
  expect(await f.message(slack, confirm)).toBe("Computer request refused.");
  expect(f.queued).toHaveLength(0);
});

test("shared, mismatched, app and forged-installation attempts do not join; existing owners cannot merge", async () => {
  const f = fixture();
  for (const override of [
    { kind: "shared" },
    { origin: "app" },
    { peer: "someone-else" },
  ] as const) {
    expect(await f.message({ ...telegram, ...override }, "/computer link")).toBeUndefined();
  }
  const confirm = await f.link();
  expect(await f.message({ ...slack, installation: "foreign" }, confirm)).toBe(
    "Computer request refused.",
  );
  expect(await f.message(slack, confirm)).toBe("Computer linked.");
  const another = { ...slack, installation: "other" };
  const offer = await f.message(another, "/computer link");
  expect(await f.message(telegram, String(offer))).toBe("Computer request refused.");
  expect(await f.message(slack, "/computer unlink")).toBe("Computer link cancelled.");
  await f.message(telegram, "after");
  await f.queued[0]!();
  expect(f.plans[0]?.computerId).toBeUndefined();
});
const image = "mikan-sandbox:local-arm64";
test.skipIf(spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" }).status !== 0)(
  "two admitted private offices reach the same live process through independent Pi Env leases",
  async () => {
    const f = fixture();
    expect(await f.message(slack, await f.link())).toBe("Computer linked.");
    await f.message(slack, "inspect");
    await f.queued.shift()!();
    const computer = f.plans[0]?.computerId;
    if (!computer) throw Error("No computer");
    const key = `personal-${computer}`;
    f.restart();
    const manager = new DockerContainerManager(image, {
      engine: "docker",
      workspaceRoot: f.workspace.root,
    });
    const resolver = new ActorExecutionResolver(manager);
    const name = DockerContainerManager.containerName(key);
    const docker = (...args: string[]) =>
      execFileSync("docker", args, { encoding: "utf8", timeout: 8000 }).trim();
    const inspect = (field: string) => docker("inspect", "--format", field, name);
    const value = randomUUID();
    const run = async (record: Partial<EdgeFacts>, command: string) => {
      let output: string | undefined;
      await f.message(record, "execute", async (scope) => {
        const session = resolver.session(scope.officeView().address, manager);
        try {
          const selected = await session.resolveForRun(scope.workspaceProjection());
          expect(selected.projection.personalWorkspace).toBe(`/workspace/${key}`);
          const env = session.env();
          if (!env) throw Error("missing environment");
          let out = "";
          const result = await env.exec(
            command,
            { timeout: 6, onOutput: (t) => (out += t) },
            TEST_CONTEXT,
          );
          if (!result.ok) throw result.error;
          expect(result.value.exitCode, out).toBe(0);
          output = out.trim();
        } finally {
          session.endRun();
        }
      });

      if (output === undefined) throw Error("No result");
      return output;
    };
    try {
      const starts = await Promise.allSettled([
        run(slack, `printf %s ${value} > draft && cat draft`),
        run(telegram, "pwd"),
      ]);
      expect(starts).toEqual([
        { status: "fulfilled", value },
        { status: "fulfilled", value: `/workspace/${key}` },
      ]);
      const id = inspect("{{.Id}}");
      expect(
        inspect("{{range .Mounts}}{{println .Destination}}{{end}}").split("\n").toSorted(),
      ).toEqual(["/mikan-sandbox-helper", `/workspace/${key}`]);
      const secret = await run(
        slack,
        `python3 - <<'PYTHON'
import os, socket, secrets
s=socket.socket();s.bind(('127.0.0.1',17893));s.listen();v=secrets.token_hex(24);print(v,flush=True)
if os.fork():os._exit(0)
os.setsid()
for fd in range(3):os.close(fd)
s.settimeout(30)
for _ in range(2):
 c,_=s.accept();c.sendall(v.encode());c.close()
PYTHON`,
      );
      expect(secret).toMatch(/^[0-9a-f]{48}$/);
      f.restart();
      const query = `python3 -c 'import socket; print(socket.create_connection(("127.0.0.1",17893),2).recv(64).decode())'`;
      expect(await run(telegram, `${query} && cat draft && printf ' edited' >> draft`)).toBe(
        `${secret}\n${value}`,
      );
      expect(await run(slack, `${query} && cat draft`)).toBe(`${secret}\n${value} edited`);
      expect(inspect("{{.Id}}")).toBe(id);
      expect(readFileSync(join(f.workspace.root, key, "draft"), "utf8")).toBe(`${value} edited`);
    } finally {
      await manager.remove(key);
    }
  },
  40000,
);

test("a job completion keeps its original computer grant or stops; it never falls back to the office", async () => {
  const f = fixture();
  expect(await f.message(slack, await f.link())).toBe("Computer linked.");
  for (const endpoint of [slack, telegram]) await f.message(endpoint, "start job");
  const journal = f.restart();
  for (const w of journal.recover()) {
    const job = w.registerJob("check");
    expect(job).toBeDefined();
    w.settle();
    expect(job?.complete({ status: "exited", exitCode: 0 })).toBe(true);
  }
  await f.message(telegram, "/computer unlink");
  const children = journal.acceptCompletedJobs();
  expect(children.map((w) => w.anchor.platform)).toEqual(["slack"]);
  await children[0]!.withOffice((scope) =>
    expect(materializeWorkspace(scope.workspaceProjection()).computerId).toBeTruthy(),
  );
});

test.each(["own_message", "human_file"] as const)(
  "linked %s refuses inbound office files before download instead of looking up a stale name",
  async (origin) => {
    const f = fixture();
    expect(await f.message(slack, await f.link())).toBe("Computer linked.");
    const download = vi.fn(async () => [{ name: "report", workspaceFile: "old-report" }]);
    const actor = { ...slack, origin, occurrence: "file-01" };
    expect(await f.message(actor, "summarize", undefined, download)).toContain("not available");
    expect(await f.message(actor, "summarize", undefined, download)).toBeUndefined();
    expect(download).not.toHaveBeenCalled();
    expect(f.queued).toHaveLength(0);
  },
);

test.each([slack, telegram])(
  "personal inbox publishes distinct verified files only into the linked computer: $installation",
  async (actor) => {
    const f = fixture();
    await f.message(slack, await f.link());
    const files = ["first", "second"].map((value) => ({
      name: "../同名.csv",
      download: async (path: string) => {
        writeFileSync(path, value);
      },
    }));
    const legacy = vi.fn(async () => []);
    await f.message(
      { ...actor, origin: actor === slack ? "human_file" : "own_message" },
      "read",
      async () => {},
      legacy,
      files,
    );
    expect(legacy).not.toHaveBeenCalled();
    const names = f.inputs[0] ?? [];
    expect(new Set(names).size).toBe(2);
    const mount = f.plans[0]!.mounts[0]!;
    expect(names.map((name) => readFileSync(join(mount.source, name), "utf8"))).toEqual([
      "first",
      "second",
    ]);
    expect(
      readdirSync(f.workspace.office(actor.office).dir).filter((n) => n.startsWith("attachment-")),
    ).toEqual([]);
  },
);
test("revoking during a download prevents publication and execution", async () => {
  const f = fixture();
  await f.message(slack, await f.link());
  await f.message(slack, "check", async () => {});
  let reached = false;
  await f.message(telegram, "read", undefined, undefined, [
    {
      name: "private.txt",
      download: async (path) => {
        writeFileSync(path, "cancelled");
        reached = true;
        await f.message(telegram, "/computer unlink");
      },
    },
  ]);
  expect(reached).toBe(true);
  expect(f.queued).toHaveLength(0);
  expect(readdirSync(f.plans[0]!.mounts[0]!.source)).toEqual([]);
});

test("relinking keeps files but starts an empty context, not a legacy or previously revoked session", async () => {
  const f = fixture();
  const seen = new Set<string>();
  let computer: string | undefined;
  await f.message(telegram, "before", async (run) => {
    await run.chat.append({ text: "old chat" });
  });
  for (let i = 0; i < 2; i++) {
    expect(await f.message(slack, await f.link())).toBe("Computer linked.");
    for (const actor of i === 0 ? [slack, telegram] : [telegram])
      await f.message(actor, "now", async (run) => {
        expect(await run.chat.read({ offset: 0, limit: 20 })).toEqual([]);
        const id = materializeWorkspace(run.workspaceProjection()).computerId;
        computer ??= id;
        expect(id).toBe(computer);
        expect(run.personalContext).toBeTruthy();
        if (!run.personalContext) throw Error("unbound");
        expect(seen.has(run.personalContext)).toBe(false);
        seen.add(run.personalContext);
      });
    await f.message(telegram, "/computer unlink");
  }
});

test("plain-text controls name both ends, reject edited confirmations, and never start agent work", async () => {
  const f = fixture();
  const offer = await f.message(slack, "!computer link");
  expect(offer).toMatch(/^!computer join [a-f0-9-]+ slack:T1:U1$/);
  const approval = await f.message(telegram, String(offer));
  expect(approval).toMatch(/^!computer confirm [a-f0-9-]+ telegram:bot:123$/);
  expect(await f.message(slack, String(approval).replace(/123$/, "456"))).toBe(
    "Computer request refused.",
  );
  expect(await f.message(slack, String(approval))).toBe("Computer linked.");
  expect(await f.message(telegram, "!computer status")).toContain("Linked");
  expect(await f.message(slack, "!computer unlink")).toBe("Computer link cancelled.");
  expect(await f.message(slack, "!computer status")).toContain("Not linked");
  expect(f.queued).toHaveLength(0);
});

test("switching off linked computers never redirects their next message into a legacy office", async () => {
  const f = fixture();
  await f.message(slack, await f.link());
  f.disable();
  expect(await f.message(telegram, "my private work")).toContain("disabled");
  expect(f.queued).toHaveLength(0);
  await f.message({ ...slack, installation: "unlinked" }, "ordinary");
  expect(f.queued).toHaveLength(1);
});
test("a failed batch never starts the agent or publishes the first successful download", async () => {
  const f = fixture();
  await f.message(slack, await f.link());
  await f.message(slack, "check", async () => {});
  await f.message(telegram, "read files", undefined, undefined, [
    { name: "first", download: async (path) => writeFileSync(path, "ok") },
    {
      name: "second",
      download: async () => {
        throw Error("missing");
      },
    },
  ]);
  expect(readdirSync(f.plans[0]!.mounts[0]!.source)).toEqual([]);
  expect(f.queued).toHaveLength(0);
});

test.each(["file", "reply"] as const)(
  "unlink while resolving a %s cannot send the old result after relinking or restart",
  async (kind) => {
    const f = fixture();
    expect(await f.message(slack, await f.link())).toBe("Computer linked.");
    await f.message(telegram, "old work");
    const journal = f.restart();
    const [work] = journal.recover();
    if (!work) throw Error("missing work");
    const received: string[] = [];
    let revoked = false;
    async function revoke() {
      if (revoked) return;
      revoked = true;
      expect(await f.message(telegram, "!computer unlink")).toBe("Computer link cancelled.");
      expect(await f.message(slack, await f.link())).toBe("Computer linked.");
    }
    const destination = {
      platform: "telegram",
      installation: "bot",
      locate: async () => {
        await revoke();
        return {
          peer: "123",
          reply: async (
            text: string,
            confirm?: (ref: { channel: string; message: string }) => void,
          ) => {
            received.push(text);
            confirm?.({ channel: "123", message: "m1" });
          },
        };
      },
      locateFile: async () => {
        await revoke();
        return async (bytes: Uint8Array) => {
          received.push(Buffer.from(bytes).toString());
        };
      },
    };
    const route = journal.connectOutbox(destination);
    if (kind === "file") {
      const result = await Promise.allSettled([
        work.attachBytes(Buffer.from("old"), "old.txt", undefined, 1),
      ]);
      expect(received).toEqual([]);
      expect(result[0]?.status).toBe("rejected");
    } else {
      expect(work.settle("old")).toBe(true);
      await route.send(work.replyId);
    }
    expect(revoked).toBe(true);
    expect(received).toEqual([]);
    await f.message(telegram, "new work");
    const next = f.restart();
    const live = next.connectOutbox(destination);
    await live.retry();
    expect(received).toEqual([]);
    const [fresh] = next.recover();
    if (!fresh) throw Error("missing fresh work");
    if (kind === "file") await fresh.attachBytes(Buffer.from("new"), "new.txt", undefined, 1);
    else {
      expect(fresh.settle("new")).toBe(true);
      await live.send(fresh.replyId);
    }
    await live.retry();
    expect(received).toEqual(["new"]);
  },
);

test("unlink after part one keeps its acknowledgement but blocks remaining parts across restart", async () => {
  const f = fixture((_, text) => text.split("|"));
  await f.message(slack, await f.link());
  await f.message(telegram, "split");
  const journal = f.restart();
  const [work] = journal.recover();
  if (!work) throw Error("missing work");
  const delivered: string[] = [];
  let lookups = 0;
  const destination = {
    platform: "telegram",
    installation: "bot",
    locate: async () => {
      if (++lookups === 3) {
        await f.message(telegram, "!computer unlink");
        await f.message(slack, await f.link());
      }
      return {
        peer: "123",
        reply: async (
          text: string,
          confirm?: (ref: { channel: string; message: string }) => void,
        ) => {
          delivered.push(text);
          confirm?.({ channel: "123", message: "m1" });
        },
      };
    },
  };
  const route = journal.connectOutbox(destination);
  expect(work.settle("one|two")).toBe(true);
  await route.send(work.replyId);
  expect(lookups).toBe(3);
  expect(delivered).toEqual(["one"]);
  await f.restart().connectOutbox(destination).retry();
  expect(delivered).toEqual(["one"]);
  expect(lookups).toBe(3);
});
