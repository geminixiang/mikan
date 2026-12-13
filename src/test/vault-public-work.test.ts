import { expect, test, vi } from "vitest";
import { bindPublicWork, publicStoryRequest, storyIds } from "../vault/public-work.js";

function fixture() {
  let live = true;
  const call = vi.fn(
    async (_request: string): Promise<unknown> => ({
      jsonrpc: "2.0",
      id: 1,
      result: {
        structuredContent: { ok: true, data: { story_ids: [123, 456], private: "not for chat" } },
      },
    }),
  );
  const revoke = vi.fn(async () => {});
  const read = async () => storyIds(await call(publicStoryRequest));
  const mint = vi.fn(async () => ({ read, revoke }));
  const boundPublicWork = bindPublicWork(() => live, mint);
  return {
    boundPublicWork,
    mint,
    read,
    call,
    revoke,
    end: () => {
      live = false;
    },
  };
}

test("public selection dispatches only the reviewed HN read and projects only story IDs", async () => {
  const f = fixture();
  const selection = f.boundPublicWork.publicActions();
  await expect(
    Reflect.apply(selection.topStoryIds, selection, [{ actionId: "sentry.read" }]),
  ).rejects.toThrow();
  expect(f.mint).not.toHaveBeenCalled();
  await expect(selection.topStoryIds()).resolves.toEqual([123, 456]);
  expect(f.call.mock.calls.map(([body]) => JSON.parse(body))).toEqual([
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "execute_action",
        arguments: { actionId: "hackernews.get_top_stories", connectionName: "default", input: {} },
      },
    },
  ]);
  expect(f.revoke).toHaveBeenCalledOnce();
});

test("work ending during mint revokes without using the bearer or returning a result", async () => {
  const f = fixture();
  f.mint.mockImplementationOnce(async () => {
    f.end();
    return { read: f.read, revoke: f.revoke };
  });
  await expect(f.boundPublicWork.publicActions().topStoryIds()).rejects.toThrow();
  expect(f.call).not.toHaveBeenCalled();
  expect(f.revoke).toHaveBeenCalledOnce();
});

test("does not return the IDs if work ended while revoking", async () => {
  const f = fixture();
  f.revoke.mockImplementationOnce(async () => {
    f.end();
  });
  await expect(f.boundPublicWork.publicActions().topStoryIds()).rejects.toThrow();
});

test("invalid upstream data is not returned and is never retried against a different scope", async () => {
  const f = fixture();
  f.call.mockResolvedValueOnce({
    jsonrpc: "2.0",
    id: 1,
    result: { structuredContent: { ok: true, data: { story_ids: [123, "not an ID"] } } },
  });
  await expect(f.boundPublicWork.publicActions().topStoryIds()).rejects.toThrow();
  expect(f.call).toHaveBeenCalledTimes(1);
  expect(f.revoke).toHaveBeenCalledOnce();
});
