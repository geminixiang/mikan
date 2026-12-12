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
    grant: vi.fn(async () => grant),
  };
  const live = openGithubComputer({
    instance: "instance-a",
    generation: generation.signal,
    observe: async () => engine,
    owner,
  });
  return {
    live,
    send,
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
    expect(reply.body.toString()).toBe("Unsupported redirect through sandbox egress.");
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
  expect(live.signal.aborted).toBe(true);
  expect((await pending).body.toString()).not.toContain(canary);
  await live.dispatch(request);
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
test("a bridge exception becomes fixed local 401 guidance without replay or raw diagnostics", async () => {
  const { live, send } = rig();
  send.mockRejectedValueOnce(new Error("private-bridge-canary"));
  const first = await live.dispatch(request);
  expect(first).toEqual({
    status: 401,
    body: Buffer.from(
      "GitHub access unavailable. Use /pi-login github in your own DM or contact the operator.",
    ),
  });
  expect(await live.dispatch(request)).toEqual(first);
  expect(send).toHaveBeenCalledOnce();
});
test("never substitutes the API proxy for unavailable git, uploads, raw, SSH or LFS routes", async () => {
  const { live, send } = rig();
  for (const [host, path] of [
    ["github.com", "/acme/repo.git/git-receive-pack"],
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
    expect(out.body.toString()).toBe("Not supported through sandbox egress.");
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
