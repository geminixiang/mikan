import { vi } from "vitest";
import type { SlackRawMessage } from "../../adapters/slack/types.js";

export const SLACK_TIER_LIMITS = {
  "conversations.history": 50,
  "conversations.replies": 50,
  "conversations.info": 50,
  "conversations.list": 20,
  "users.list": 20,
};
const WINDOW_MS = 60_000;

interface Rejection {
  method: string;
  channel?: string;
  times: number;
  reply: { status: number; retryAfter?: number } | { error: string } | "dropped";
}
interface Limits {
  perMinute?: Partial<Record<string, number>>;
  retryAfter?: number;
}

function page<T>(items: readonly T[], form: URLSearchParams) {
  const start = Number(form.get("cursor") ?? 0);
  const end = start + Number(form.get("limit") ?? items.length);
  return {
    items: items.slice(start, end),
    response_metadata: { next_cursor: end < items.length ? String(end) : "" },
  };
}

export function fakeSlackWorkspace({ perMinute = {}, retryAfter }: Limits = {}) {
  const channels = new Map<string, { kind: "shared" | "direct"; messages: SlackRawMessage[] }>();
  const calls: { method: string; at: number; channel?: string; status: number }[] = [];
  const posts: { at: number; channel: string; text: string }[] = [];
  const windows = new Map<string, { start: number; count: number }>();
  const rejections: Rejection[] = [];
  const listed = (kind: "shared" | "direct") =>
    [...channels].flatMap(([id, channel]) => (channel.kind === kind ? [id] : []));

  function messagesOf(form: URLSearchParams, thread: boolean) {
    const all = channels.get(form.get("channel") ?? "")?.messages ?? [];
    const latest = Number(form.get("latest") ?? Infinity);
    const root = form.get("ts");
    const chosen = thread
      ? all.filter((m) => m.ts === root || m.thread_ts === root)
      : all.filter((m) => !m.thread_ts || m.thread_ts === m.ts);
    const sorted = chosen
      .filter((m) => Number(m.ts) < latest)
      .toSorted((a, b) => (Number(a.ts) - Number(b.ts)) * (thread ? 1 : -1));
    const { items, response_metadata } = page(sorted, form);
    return { ok: true, messages: items, response_metadata };
  }

  function answer(method: string, form: URLSearchParams): object {
    if (method === "auth.test")
      return { ok: true, user_id: "UBOT", bot_id: "B001", team_id: "T001" };
    if (method === "conversations.history") return messagesOf(form, false);
    if (method === "conversations.replies") return messagesOf(form, true);
    if (method === "users.list")
      return { ok: true, members: [{ id: "U001", name: "ann", is_bot: false }] };
    if (method === "conversations.list") {
      const direct = form.get("types") === "im";
      const { items, response_metadata } = page(listed(direct ? "direct" : "shared"), form);
      const channel = (id: string) =>
        direct ? { id, user: "U001" } : { id, name: id.toLowerCase(), is_member: true };
      return { ok: true, channels: items.map(channel), response_metadata };
    }
    if (method === "chat.postMessage") {
      const channel = form.get("channel") ?? "";
      posts.push({ at: Date.now(), channel, text: form.get("text") ?? "" });
      return { ok: true, channel, ts: `${(Date.now() / 1000).toFixed(3)}${posts.length}` };
    }
    return { ok: true };
  }

  function throttled(method: string): number | undefined {
    const limit = perMinute[method];
    if (limit === undefined) return undefined;
    const now = Date.now();
    const current = windows.get(method);
    const window = current && now - current.start < WINDOW_MS ? current : { start: now, count: 0 };
    windows.set(method, window);
    if (window.count < limit) {
      window.count += 1;
      return undefined;
    }
    return retryAfter ?? Math.ceil((window.start + WINDOW_MS - now) / 1000);
  }

  function rejected(method: string, channel: string | undefined) {
    const rejection = rejections.find(
      (r) => r.method === method && r.times > 0 && (!r.channel || r.channel === channel),
    );
    if (rejection) rejection.times -= 1;
    return rejection?.reply;
  }

  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const method = new URL(String(url)).pathname.split("/").at(-1)!;
    const form = new URLSearchParams(String(init?.body));
    const channel = form.get("channel") ?? undefined;
    const record = (status: number) => calls.push({ method, at: Date.now(), channel, status });
    const reply = rejected(method, channel);
    if (reply === "dropped") {
      record(0);
      throw new TypeError("fetch failed");
    }
    const wait = reply && "status" in reply ? reply.retryAfter : throttled(method);
    const status = reply && "status" in reply ? reply.status : wait === undefined ? 200 : 429;
    record(status);
    if (status !== 200)
      return new Response("", {
        status,
        headers: wait === undefined ? {} : { "retry-after": String(wait) },
      });
    return Response.json(
      reply && "error" in reply ? { ok: false, error: reply.error } : answer(method, form),
    );
  });

  return {
    fetch,
    calls,
    posts,
    count: (method: string, status?: number) =>
      calls.filter((c) => c.method === method && (status === undefined || c.status === status))
        .length,
    channel(id: string, kind: "shared" | "direct", messages: SlackRawMessage[] = []) {
      channels.set(id, { kind, messages });
      return messages;
    },
    say: (id: string, message: SlackRawMessage) => channels.get(id)!.messages.push(message),
    reject: (rejection: Rejection) => rejections.push(rejection),
    recover: () => rejections.splice(0),
  };
}
