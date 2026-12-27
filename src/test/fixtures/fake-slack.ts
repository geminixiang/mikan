import { vi } from "vitest";

export const SLACK_STREAM_TEXT_LIMIT = 12_000;

export interface SlackFault {
  reply: { error: string; status?: number } | { status: number } | "dropped";
  applied: boolean;
}

function shownText(form: URLSearchParams): string {
  const blocks: { text?: string }[] = JSON.parse(form.get("blocks") ?? "[]");
  return blocks.map((block) => block.text).join("\n\n") || (form.get("text") ?? "");
}

function identity(method: string, form: URLSearchParams): object | undefined {
  if (method === "auth.test") return { ok: true, user_id: "B001", team_id: "T001" };
  if (method === "users.info")
    return {
      ok: true,
      user: { id: form.get("user"), team_id: "T001", is_bot: false, is_app_user: false },
    };
  if (method !== "conversations.info") return undefined;
  const id = form.get("channel") ?? "";
  return { ok: true, channel: { id, is_im: id.startsWith("D"), user: "U001" } };
}

export function fakeSlack() {
  const messages = new Map<string, { text: string; streaming: boolean }>();
  const calls: string[] = [];
  const faults = new Map<string, SlackFault[]>();
  const holds = new Map<string, { entered(): void; released: Promise<void> }>();
  const writes = { now: 0, peak: 0 };
  const refuse = (error: string) => ({ ok: false, error });
  const perform = (method: string, form: URLSearchParams): object => {
    if (!method.startsWith("chat.")) return identity(method, form) ?? { ok: true };
    const creates = method === "chat.postMessage" || method === "chat.startStream";
    const ts = creates ? `100.${messages.size + 1}` : (form.get("ts") ?? "");
    const sent = { ok: true, channel: form.get("channel"), ts };
    const text = form.get("markdown_text") ?? "";
    if (method === "chat.postMessage")
      messages.set(ts, { text: shownText(form), streaming: false });
    if (method === "chat.startStream") messages.set(ts, { text, streaming: true });
    if (creates) return sent;
    const message = messages.get(ts);
    if (!message) return refuse("message_not_found");
    if (method === "chat.update") {
      if (message.streaming) return refuse("streaming_state_conflict");
      message.text = shownText(form);
      return sent;
    }
    if (!message.streaming) return refuse("message_not_in_streaming_state");
    if (method === "chat.stopStream") message.streaming = false;
    else if (message.text.length + text.length > SLACK_STREAM_TEXT_LIMIT)
      return refuse("msg_too_long");
    else message.text += text;
    return sent;
  };
  const respond = (method: string, form: URLSearchParams) => {
    const fault = faults.get(method)?.shift();
    const result = !fault || fault.applied ? perform(method, form) : {};
    if (!fault) return Response.json(result);
    if (fault.reply === "dropped") throw new TypeError("fetch failed");
    const { status = 200 } = fault.reply;
    const body = "error" in fault.reply ? refuse(fault.reply.error) : {};
    return Response.json(body, { status, headers: { "retry-after": "0" } });
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const method = new URL(String(url)).pathname.split("/").at(-1)!;
    calls.push(method);
    const writing = method.startsWith("chat.");
    if (writing) writes.peak = Math.max(writes.peak, ++writes.now);
    try {
      const hold = holds.get(method);
      holds.delete(method);
      hold?.entered();
      await hold?.released;
      return respond(method, new URLSearchParams(String(init?.body)));
    } finally {
      if (writing) writes.now -= 1;
    }
  });
  return {
    calls,
    fetch,
    shown: () => [...messages.values()],
    count: (method: string) => calls.filter((call) => call === method).length,
    concurrentWrites: () => writes.peak,
    fail: (method: string, ...list: SlackFault[]) => faults.set(method, list),
    expire: () => messages.forEach((message) => (message.streaming = false)),
    hold(method: string) {
      let enter!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((resolve) => (enter = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      holds.set(method, { entered: enter, released });
      return { entered, release };
    },
  };
}
