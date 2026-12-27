import { test, expect, vi } from "vitest";
import { openGithubComputer } from "../sandbox/github-computer.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { resolve, promise };
}
const request = {
  connect: "api.github.com:443",
  sni: "api.github.com",
  authority: "api.github.com",
  path: "/graphql",
  method: "POST",
  body: Buffer.from('{"query":"query { viewer { id } }"}'),
};
function rig() {
  const generation = new AbortController(),
    grantLife = new AbortController();
  let engine = "instance-a";
  const canary = "private-token-canary";
  const send = vi.fn(async () => ({ status: 200, body: Buffer.from('{"login":"owner-a"}') }));
  const grant = { signal: grantLife.signal, current: vi.fn(() => true), api: send };
  const owner = {
    signal: generation.signal,
    current: vi.fn(() => true),
    linked: () => true,
    grant: vi.fn(async () => grant),
  };
  const live = openGithubComputer({
    instance: "instance-a",
    observe: async () => engine,
    owner,
  });
  return {
    live,
    send,
    linked: () => true,
    grant,
    grantLife,
    generation,
    owner,
    canary,
    replace: () => {
      engine = "instance-b";
    },
  };
}
test.each([300, 301, 302, 303, 304, 305, 307, 308, 399])(
  "rejects upstream %s without exposing Location, headers or body, replaying or following",
  async (status) => {
    const { live, send, canary } = rig();
    send.mockResolvedValue({ status, body: Buffer.from(canary) });
    const reply = await live.dispatch(request);
    expect(reply.status).toBe(502);
    expect(reply.body.toString()).toContain("Check whether the write completed before retrying.");
    expect(send).toHaveBeenCalledTimes(1);
  },
);
test("rechecks the engine and owner after async grant selection and the grant before each send", async () => {
  const { live, send, grant } = rig();
  expect((await live.dispatch(request)).status).toBe(200);
  grant.current.mockReturnValueOnce(false);
  expect((await live.dispatch(request)).status).not.toBe(200);
  expect((await live.dispatch(request)).status).toBe(401);
  expect(send).toHaveBeenCalledTimes(1);
});
test("does not send when the engine changes while a grant is pending", async () => {
  const { live, send, owner, grant, replace } = rig();
  owner.grant.mockImplementationOnce(async () => {
    replace();
    return grant;
  });
  expect((await live.dispatch(request)).status).toBe(403);
  expect(send).not.toHaveBeenCalled();
});
test("fences active connections and pending responses on forget or idle; no cached credential or remote exception reaches the guest", async () => {
  const { live, send, grantLife, canary } = rig();
  const entered = deferred(),
    finish = deferred();
  send.mockImplementationOnce(async () => {
    entered.resolve();
    await finish.promise;
    return { status: 200, body: Buffer.from(canary) };
  });
  const pending = live.dispatch(request);
  await entered.promise;
  grantLife.abort();
  finish.resolve();
  expect(live.signal.aborted).toBe(false);
  expect((await pending).body.toString()).not.toContain(canary);
  const retry = await live.dispatch(request);
  expect(retry.status).toBe(401);
  expect(retry.body.toString()).toBe("Reconnect GitHub in your DM.");
  expect(send).toHaveBeenCalledTimes(1);
});
test("an upstream 401 immediately fences concurrent calls without retiring the local denial transport", async () => {
  const { live, send } = rig();
  const entered = deferred(),
    release = deferred();
  send
    .mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { status: 200, body: Buffer.from("stale-success") };
    })
    .mockResolvedValueOnce({ status: 401, body: Buffer.from("remote-error") });
  const pending = live.dispatch(request);
  await entered.promise;
  const first = await live.dispatch(request);
  expect(first.status).toBe(401);
  release.resolve();
  expect(await pending).toEqual(first);
  expect(await live.dispatch(request)).toEqual(first);
  expect(send).toHaveBeenCalledTimes(2);
});
test("a submitted mutation with a lost result is never described as a login failure", async () => {
  const { live, send } = rig();
  send.mockImplementationOnce(async (req?: { submitted?: () => void }) => {
    req?.submitted?.();
    throw Error("private result");
  });
  const reply = await live.dispatch({ ...request, path: "/repos/acme/example/pulls" });
  expect(reply.status).toBe(502);
  expect(reply.body.toString()).toMatch(/check GitHub before retrying/i);
  expect(send).toHaveBeenCalledOnce();
});
test("stock OC disables API too without looking up a grant", async () => {
  const { owner } = rig();
  const live = openGithubComputer({
    instance: "a",
    observe: async () => "a",
    owner: { ...owner, gitSupported: false },
  });
  const reply = await live.dispatch(request);
  expect(reply.status).toBe(422);
  expect(reply.body.toString()).toContain("not supported on this installation");
  expect(owner.grant).not.toHaveBeenCalled();
});
test("one failed request hides its cause, is not replayed and does not block the next", async () => {
  const { live, send } = rig();
  send.mockRejectedValueOnce(new Error("private-bridge-canary"));
  const first = await live.dispatch({ ...request, method: "GET", path: "/user" });
  expect(first.status).toBe(502);
  expect(first.body.toString()).not.toMatch(/canary|pi-login/);
  expect(send).toHaveBeenCalledOnce();
  expect((await live.dispatch(request)).status).toBe(200);
});
test.each([
  [
    "/acme/demo/info/refs?service=git-upload-pack",
    "/acme/demo.git/info/refs?service=git-upload-pack",
  ],
  [
    "/user_corp/a.b/info/refs?service=git-upload-pack",
    "/user_corp/a.b.git/info/refs?service=git-upload-pack",
  ],
  [
    `/acme/${"a".repeat(100)}/info/refs?service=git-upload-pack`,
    `/acme/${"a".repeat(100)}.git/info/refs?service=git-upload-pack`,
  ],
  [`/acme/${"a".repeat(101)}.git/info/refs?service=git-upload-pack`, undefined],
  ["/../demo/info/refs?service=git-upload-pack", undefined],
  ["/acme/../info/refs?service=git-upload-pack", undefined],
  ["/acme/..git/info/refs?service=git-upload-pack", undefined],
  ["/_bad/demo/info/refs?service=git-upload-pack", undefined],
  ["/acme/demo/info/refs?service=git-upload-pack&x=1", undefined],
  ["/acme/demo/info/refs?service=git-UPLOAD-pack", undefined],
  ["/acme/demo/info/refs?service=git-upload-pack&service=git-upload-pack", undefined],
  ["/acme/demo/info/refs?service=git-%75pload-pack", undefined],
  ["/acme/demo.git/%2e%2e/demo/info/refs?service=git-upload-pack", undefined],
  [
    "/acme/.git/info/refs?service=git-upload-pack",
    "/acme/.git.git/info/refs?service=git-upload-pack",
  ],
  ["/acme/demo.GIT/git-upload-pack", undefined],
  [
    "/acme/demo.GIT/info/refs?service=git-upload-pack",
    "/acme/demo.git/info/refs?service=git-upload-pack",
  ],
  ["/acme/demo/info/lfs/objects/batch", undefined],
])("git address %s is sent as %s", async (path, expected) => {
  const { live, send, grant } = rig();
  Object.assign(grant, { git: send });
  const reply = await live.dispatch({
    ...request,
    connect: "github.com:443",
    authority: "github.com",
    sni: "github.com",
    method: "GET",
    path,
  });
  expect(reply.status).toBe(expected ? 200 : 422);
  if (expected) expect(send).toHaveBeenCalledWith(expect.objectContaining({ path: expected }));
  else expect(send).not.toHaveBeenCalled();
  expect((await live.dispatch(request)).status).toBe(200);
});
test("an unused download is cancelled when access ends before it is delivered", async () => {
  const { live, send, replace } = rig();
  const cancel = vi.fn();
  send.mockImplementationOnce(async () => {
    replace();
    return { status: 200, body: Buffer.alloc(0), cancel };
  });
  expect((await live.dispatch(request)).status).not.toBe(200);
  expect(cancel).toHaveBeenCalledOnce();
});
test("git push without git capability gives installation guidance, never an API call", async () => {
  const { live, send } = rig();
  const out = await live.dispatch({
    ...request,
    connect: "github.com:443",
    authority: "github.com",
    sni: "github.com",
    path: "/acme/repo.git/git-receive-pack",
  });
  expect(out.status).toBe(422);
  expect(out.body.toString()).toBe(
    "Git over HTTPS is not supported on this installation. Ask the operator to enable it.",
  );
  expect(send).not.toHaveBeenCalled();
  expect((await live.dispatch(request)).status).toBe(200);
});
test("an upstream 413 advises a smaller request and checking write outcome", async () => {
  const { live, send } = rig();
  send.mockResolvedValue({ status: 413, body: Buffer.from("private") });
  const out = await live.dispatch(request);
  expect(out.status).toBe(413);
  expect(out.body.toString()).toContain("smaller");
  expect(out.body.toString()).not.toContain("private");
});
test("never substitutes the API proxy for unavailable git, uploads, raw, SSH or LFS routes", async () => {
  const { live, send } = rig();
  for (const [host, path] of [
    ["github.com", "/acme/repo.git/info/lfs/objects/batch"],
    ["uploads.github.com", "/upload"],
    ["raw.githubusercontent.com", "/acme/repo/main/file"],
    ["github.com:22", "/acme/repo"],
  ]) {
    const out = await live.dispatch({
      ...request,
      connect: `${host}:443`,
      authority: host!,
      sni: host!,
      path: path!,
    });
    expect(out.body.toString()).toContain(
      "Use a canonical GitHub HTTPS remote in your verified DM.",
    );
  }
  expect(send).not.toHaveBeenCalled();
});
test.each([
  { connect: "example.com:443" },
  { sni: "github.com" },
  { authority: "uploads.github.com" },
  { path: "//example.com/path" },
  { path: "/\\\\example.com" },
  { path: "https://example.com/graphql" },
  { method: "CONNECT" },
])("rejects substituted transport evidence before grant lookup: %j", async (change) => {
  const { live, owner, send } = rig();
  expect((await live.dispatch({ ...request, ...change })).status).not.toBe(200);
  expect(owner.grant).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

test("Git RPC forwards the original method and canonical .git path after grant selection", async () => {
  const { live, grant, send } = rig();
  Object.assign(grant, { git: send });
  const input = {
    ...request,
    connect: "github.com:443",
    sni: "github.com",
    authority: "github.com",
    path: "/acme/demo.GIT/git-upload-pack",
  };
  const reply = live.dispatch(input);
  input.method = "GET";
  input.path = "/acme/demo.git/git-receive-pack";
  expect((await reply).status).toBe(200);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ method: "POST", path: "/acme/demo.git/git-upload-pack" }),
  );
});

const clone = {
  connect: "github.com:443",
  sni: "github.com",
  authority: "github.com",
  method: "GET",
  path: "/acme/example.git/info/refs?service=git-upload-pack",
  body: Buffer.alloc(0),
};
const push = { ...clone, path: "/acme/example.git/info/refs?service=git-receive-pack" };
const pack = { ...clone, method: "POST", path: "/acme/example.git/git-receive-pack" };
function gitRig() {
  const built = rig();
  const git = vi.fn(
    async (): Promise<{ status: number; body: Buffer }> => ({
      status: 200,
      body: Buffer.alloc(0),
    }),
  );
  Object.assign(built.grant, { git });
  return { ...built, git };
}
const refusedText = /^GitHub refused this request \(403\)\. /;
const missingText = /^GitHub could not find this \(404\): /;
const laterText = /^GitHub is not answering right now\. Try again later\.$/;
test.each([
  ["a clone GitHub cannot find", clone, 404, 404, missingText],
  ["a clone GitHub refuses", clone, 403, 403, refusedText],
  ["a push GitHub refuses", push, 403, 403, refusedText],
  ["a push to a repository GitHub cannot find", push, 404, 404, missingText],
  ["a clone while GitHub is unavailable", clone, 503, 503, laterText],
  ["a clone the gateway could not complete", clone, 502, 503, laterText],
  ["a rate-limited clone", clone, 429, 503, laterText],
  ["a GraphQL call refused without a GitHub answer", request, 403, 403, refusedText],
  ["an API read the gateway could not find", { ...request, method: "GET" }, 404, 404, missingText],
] as const)(
  "%s says only what GitHub answered, hides the upstream body and leaves the computer usable",
  async (_name, input, upstream, status, text) => {
    const { live, send, git } = gitRig();
    const canary = "private-upstream-canary https://oc.internal/v1 oct_secret";
    const refusal = { status: upstream, body: Buffer.alloc(0), headers: { "x-private": canary } };
    (input.sni === "github.com" ? git : send).mockResolvedValueOnce(refusal);
    const reply = await live.dispatch(input);
    expect(reply.status).toBe(status);
    expect(reply.body.toString()).toMatch(text);
    expect(JSON.stringify(reply)).not.toContain("canary");
    expect(reply.body.toString()).not.toMatch(
      /reconnect|sign|log ?in|push|read-only|install|check whether the write/i,
    );
    expect(live.needsReattachment).toBe(false);
    expect((await live.dispatch(request)).status).toBe(200);
    expect((await live.dispatch(clone)).status).toBe(200);
  },
);
test.each([
  ["a git push", { ...pack, body: Buffer.from("0000") }],
  ["an API POST", { ...request, path: "/repos/acme/example/pulls" }],
] as const)("%s that was sent is never called retryable", async (_name, input) => {
  for (const answer of [503, 500, 429, 409, "dropped"] as const) {
    const { live, send, git } = gitRig();
    for (const forward of [send, git])
      forward.mockImplementationOnce(async (req?: { submitted?: () => void }) => {
        req?.submitted?.();
        if (answer === "dropped") throw Error("socket hang up");
        return { status: answer, body: Buffer.alloc(0) };
      });
    const reply = await live.dispatch(input);
    expect(reply.status, String(answer)).toBe(502);
    expect(reply.body.toString(), String(answer)).toMatch(/before retrying/);
    expect(reply.body.toString(), String(answer)).not.toMatch(/try again later/i);
  }
});
test("GitHub's own API refusals still reach gh unchanged", async () => {
  const { live, send } = rig();
  const body = Buffer.from('{"message":"Not Found","status":"404"}');
  send.mockResolvedValueOnce({ status: 404, body });
  expect(await live.dispatch({ ...request, method: "GET" })).toMatchObject({ status: 404, body });
});
