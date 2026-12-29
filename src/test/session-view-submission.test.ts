import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import { sessionViewScript } from "../adapters/web/session-view/client-assets.js";

function accepted(revision: number) {
  return Response.json(
    { ok: true, accepted: true },
    { status: 202, headers: { "Mikan-Submission-Revision": String(revision) } },
  );
}

function openComposer() {
  const text = "Send this once";
  const textarea = Object.assign(new EventTarget(), { value: text, style: {} });
  const button = { disabled: false };
  const status = { textContent: "" };
  const notice = { textContent: "" };
  const fields = new Map<string, object>([
    ['textarea[name="text"]', textarea],
    ['button[type="submit"]', button],
    ["[data-composer-status]", status],
    ["[data-earlier-failure]", notice],
  ]);
  const form = Object.assign(new EventTarget(), {
    querySelector: (selector: string) => fields.get(selector),
    token: { value: "link-token" },
    session: { value: "D1" },
    sessionKey: { value: "D1" },
  });
  let completePost!: (result: Response | Promise<Response>) => void;
  const pending = new Promise<Response>((resolve) => {
    completePost = resolve;
  });
  const fetch = vi.fn((_url: string, _options: RequestInit) => pending);
  let send!: (payload: object) => void;
  runInNewContext(sessionViewScript, {
    document: Object.assign(new EventTarget(), {
      querySelector: (selector: string) => (selector === "[data-session-composer]" ? form : null),
      body: { dataset: {} },
    }),
    window: Object.assign(new EventTarget(), { scrollTo: vi.fn() }),
    EventSource: class {
      constructor() {
        send = (payload) => this.onmessage?.({ data: JSON.stringify(payload) });
      }
      onmessage?: (event: { data: string }) => void;
    },
    crypto: globalThis.crypto,
    fetch,
  });
  return {
    submit: () => form.dispatchEvent(new Event("submit", { cancelable: true })),
    completePost,
    send,
    fetch,
    button,
    notice,
    status,
    textarea,
  };
}

test("a second submit while the first POST is pending cannot send another occurrence", async () => {
  const composer = openComposer();
  composer.submit();
  const disabledWhilePending = composer.button.disabled;
  composer.submit();
  composer.completePost(accepted(1));

  expect(composer.fetch).toHaveBeenCalledTimes(1);
  expect(disabledWhilePending).toBe(true);
  await vi.waitFor(() => expect(composer.status.textContent).toBe("Thinking…"));
  expect(composer.button.disabled).toBe(true);
  expect(composer.textarea.value).toBe("");
});

test.each([
  { outcome: "success", status: 202, ok: true, message: "Thinking…" },
  { outcome: "rejection", status: 409, ok: false, message: "Request was rejected" },
])(
  "$outcome preserves a new draft typed while the POST is pending",
  async ({ status, ok, message }) => {
    const composer = openComposer();
    composer.textarea.value = "first";
    composer.submit();
    composer.textarea.value = "second";
    composer.textarea.dispatchEvent(new Event("input"));
    composer.completePost(ok ? accepted(1) : Response.json({ ok, error: message }, { status }));

    await vi.waitFor(() => expect(composer.status.textContent).toBe(message));
    expect(composer.textarea.value).toBe("second");
    expect(composer.fetch).toHaveBeenCalledTimes(1);
    expect(composer.button.disabled).toBe(ok);
  },
);

test("a lost acknowledgement releases the composer without automatically replaying the POST", async () => {
  const composer = openComposer();
  composer.submit();
  composer.completePost(Promise.reject(new Error("connection lost")));

  await vi.waitFor(() => expect(composer.status.textContent).toBe("connection lost"));
  expect(composer.fetch).toHaveBeenCalledTimes(1);
  expect(composer.textarea.value).toBe("Send this once");
  expect(composer.button.disabled).toBe(false);
});

test("acknowledging a submission keeps an identical draft retyped while pending", async () => {
  const composer = openComposer();
  composer.textarea.value = "ping";
  composer.submit();
  for (const next of ["", "ping"]) {
    composer.textarea.value = next;
    composer.textarea.dispatchEvent(new Event("input"));
  }
  composer.completePost(accepted(1));
  await vi.waitFor(() => expect(composer.status.textContent).toBe("Thinking…"));
  expect(composer.textarea.value).toBe("ping");
  expect(composer.fetch).toHaveBeenCalledTimes(1);
});

test.each([
  { type: "refresh", running: false, message: "" },
  { type: "error", message: "Turn failed" },
])("a delayed acknowledgement cannot undo a $type event", async (event) => {
  const composer = openComposer();
  composer.submit();
  composer.send({ type: "status", running: true, revision: 1 });
  composer.send({ ...event, revision: 1 });
  composer.completePost(accepted(1));
  await vi.waitFor(() => expect(composer.textarea.value).toBe(""));
  composer.textarea.value = "next";
  composer.textarea.dispatchEvent(new Event("input"));
  expect(composer.button.disabled).toBe(false);
  expect(composer.status.textContent).toBe(event.message);
  expect(composer.fetch).toHaveBeenCalledOnce();
});

test.each([false, true])(
  "manual retry of a lost ACK follows draft identity (edited: %s)",
  async (edited) => {
    const composer = openComposer();
    composer.submit();
    composer.send({ type: "refresh", running: false, revision: 1 });
    composer.completePost(Promise.reject(new Error("connection lost")));
    await vi.waitFor(() => expect(composer.status.textContent).toBe("connection lost"));
    if (edited) {
      composer.textarea.value = "updated";
      composer.textarea.dispatchEvent(new Event("input"));
    }
    composer.fetch.mockResolvedValueOnce(accepted(edited ? 2 : 1));
    composer.submit();
    await vi.waitFor(() => expect(composer.textarea.value).toBe(""));
    const ids = composer.fetch.mock.calls.map(
      ([, request]) => JSON.parse(String(request.body)).submissionId,
    );
    expect(ids).toHaveLength(2);
    expect(ids[0] === ids[1]).toBe(!edited);
    if (!edited) expect(composer.status.textContent).not.toBe("Thinking…");
  },
);

test("a passive refresh cannot erase a submission error", async () => {
  const composer = openComposer();
  composer.submit();
  composer.completePost(Response.json({ ok: false, error: "Rejected" }, { status: 409 }));
  await vi.waitFor(() => expect(composer.status.textContent).toBe("Rejected"));
  composer.send({ type: "refresh", running: false, revision: 1 });
  expect(composer.status.textContent).toBe("Rejected");
});

test("after an offline submission the first successful retry stays busy until the run finishes", async () => {
  const composer = openComposer();
  composer.submit();
  composer.completePost(Promise.reject(new Error("offline")));
  await vi.waitFor(() => expect(composer.status.textContent).toBe("offline"));
  composer.send({ type: "snapshot", running: false, revision: 0 });
  composer.fetch.mockResolvedValueOnce(accepted(1));
  composer.submit();
  await vi.waitFor(() => expect(composer.textarea.value).toBe(""));
  composer.send({ type: "status", running: false, revision: 0 });
  composer.textarea.value = "next";
  composer.textarea.dispatchEvent(new Event("input"));
  expect(composer.button.disabled).toBe(true);
  composer.send({ type: "refresh", running: false, revision: 1 });
  expect(composer.button.disabled).toBe(false);
});

test.each([true, false])(
  "reconnection after a missed turn restores the composer (ack first: %s)",
  async (early) => {
    const composer = openComposer();
    composer.submit();
    const snapshot = {
      type: "snapshot",
      running: false,
      revision: 1,
      timelineHtml: "completed",
      entryCount: 2,
    };
    if (!early) composer.send(snapshot);
    composer.completePost(accepted(1));
    await vi.waitFor(() => expect(composer.textarea.value).toBe(""));
    if (early) composer.send(snapshot);
    composer.textarea.value = "next";
    composer.textarea.dispatchEvent(new Event("input"));
    expect(composer.button.disabled).toBe(false);
  },
);

test.each([true, false])(
  "an idle snapshot taken before acceptance cannot unlock the next draft (ack first: %s)",
  async (early) => {
    const composer = openComposer();
    composer.submit();
    const snapshot = {
      type: "snapshot",
      running: false,
      timelineHtml: "previous",
      entryCount: 2,
      revision: 0,
    };
    if (!early) {
      composer.send(snapshot);
      expect(composer.status.textContent).toBe("Sending…");
    }
    composer.completePost(accepted(1));
    await vi.waitFor(() => expect(composer.textarea.value).toBe(""));
    if (early) composer.send(snapshot);
    composer.textarea.value = "next";
    composer.textarea.dispatchEvent(new Event("input"));
    composer.submit();
    expect(composer.fetch).toHaveBeenCalledOnce();
    expect(composer.button.disabled).toBe(true);
    expect(composer.status.textContent).toBe("Thinking…");
    composer.send({ type: "status", running: true, revision: 1 });
    composer.send({ type: "refresh", running: false, revision: 1 });
    expect(composer.button.disabled).toBe(false);
  },
);

test("a queued failure from another link is visible without unlocking the newer submission", async () => {
  const composer = openComposer();
  composer.submit();
  composer.completePost(accepted(1));
  await vi.waitFor(() => expect(composer.textarea.value).toBe(""));
  composer.textarea.value = "next";
  composer.textarea.dispatchEvent(new Event("input"));
  composer.send({ type: "error", message: "Session message failed", running: false, revision: 0 });
  expect(composer.status.textContent).toBe("Thinking…");
  expect(composer.notice.textContent).toBe("An earlier session message failed.");
  expect(composer.button.disabled).toBe(true);
  composer.send({ type: "status", running: true, revision: 1 });
  expect(composer.notice.textContent).toBe("An earlier session message failed.");
  composer.send({ type: "status", running: false, revision: 1 });
  expect(composer.status.textContent).toBe("");
  expect(composer.notice.textContent).toBe("");
  expect(composer.button.disabled).toBe(false);
});

test("an unchanged retry after a second tab submitted waits for confirmation without claiming a new run", async () => {
  const composer = openComposer();
  composer.submit();
  composer.completePost(Promise.reject(new Error("offline")));
  await vi.waitFor(() => expect(composer.status.textContent).toBe("offline"));
  composer.send({ type: "refresh", running: false, revision: 2 });
  composer.fetch.mockResolvedValueOnce(accepted(3));
  composer.submit();
  await vi.waitFor(() => expect(composer.textarea.value).toBe(""));
  expect(composer.status.textContent).toBe("Checking submission…");
  composer.send({ type: "status", running: false, revision: 3 });
  expect(composer.status.textContent).toBe("");
});

test("an interrupted retry keeps its draft and submission ID without replay on reconnect", async () => {
  const composer = openComposer();
  composer.submit();
  const error = "Session message interrupted; outcome unknown";
  const interrupted = () => Response.json({ ok: false, error }, { status: 409 });
  composer.completePost(interrupted());
  await vi.waitFor(() => expect(composer.status.textContent).toBe(error));
  composer.send({ type: "snapshot", running: false, revision: 1 });
  expect(composer.textarea.value).toBe("Send this once");
  expect(composer.fetch).toHaveBeenCalledOnce();
  composer.fetch.mockResolvedValueOnce(interrupted());
  composer.submit();
  await vi.waitFor(() => expect(composer.status.textContent).toBe(error));
  const [first, retry] = composer.fetch.mock.calls;
  expect.assert(first && retry);
  expect(retry[1].body).toBe(first[1].body);
});

test("a native command rejected by Session View stays in the draft", async () => {
  const composer = openComposer();
  composer.textarea.value = "/compact keep projects";
  composer.submit();
  const error = "Send commands in the original chat app, not in Session View.";
  composer.completePost(Response.json({ ok: false, error }, { status: 400 }));
  await vi.waitFor(() => expect(composer.status.textContent).toBe(error));
  expect(composer.textarea.value).toBe("/compact keep projects");
  expect(composer.fetch).toHaveBeenCalledOnce();
});
