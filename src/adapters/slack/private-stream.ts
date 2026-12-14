import type { PrivateStream } from "../types.js";
import type { SlackWebApi } from "./types.js";

interface StreamRoute {
  channel: string;
  thread: string;
  peer: string;
  installation: string;
  current(): boolean;
  apiCall: SlackWebApi["apiCall"];
  reserve(): boolean;
  chunks(text: string): string[];
}
export function privateSlackStream(route: StreamRoute): PrivateStream {
  const { channel, thread, peer, installation } = route;
  const check = (active: () => boolean) => {
    if (!active() || !route.current()) throw Error("Private Slack stream retired");
  };
  return {
    reserve: route.reserve,
    async start(text, active) {
      check(active);
      const result = await route.apiCall("chat.startStream", {
        channel,
        thread_ts: thread,
        recipient_team_id: installation,
        recipient_user_id: peer,
        markdown_text: text,
      });
      if (
        !result.ok ||
        !("channel" in result) ||
        result.channel !== channel ||
        !("ts" in result) ||
        typeof result.ts !== "string" ||
        !result.ts.trim()
      )
        throw Error("Unconfirmed Slack stream");
      const id = result.ts;
      return {
        message: id,
        append: async (delta: string) => {
          for (const chunk of route.chunks(delta)) {
            check(active);
            const appended = await route.apiCall("chat.appendStream", {
              channel,
              ts: id,
              markdown_text: chunk,
            });
            if (!appended.ok) throw Error("Unconfirmed Slack stream append");
          }
        },
      };
    },
    async stop(id) {
      if (!route.current()) throw Error("Private Slack stream retired");
      const result = await route.apiCall("chat.stopStream", { channel, ts: id });
      if (!result.ok) throw Error("Unconfirmed Slack stream close");
    },
  };
}
