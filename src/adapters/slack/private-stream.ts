import { confirmedStreamMessage, rejectedWrite } from "./confirm-delivery.js";
import { WebAPIPlatformError } from "@slack/web-api";
import type { PrivateStream } from "../../runtime/types.js";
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
export async function stopSlackStream(
  client: Pick<SlackWebApi, "apiCall">,
  channel: string,
  ts: string,
) {
  try {
    const result = await client.apiCall("chat.stopStream", {
      channel,
      ts,
    });
    if (!result.ok) throw Error("Slack did not confirm stream closure");
  } catch (error) {
    if (
      !(error instanceof WebAPIPlatformError) ||
      error.data.ok !== false ||
      error.data.error !== "message_not_in_streaming_state"
    )
      throw error;
  }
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
      let result;
      try {
        result = await route.apiCall("chat.startStream", {
          channel,
          thread_ts: thread,
          recipient_team_id: installation,
          recipient_user_id: peer,
          markdown_text: text,
        });
      } catch (error) {
        if (rejectedWrite(error)) return null;
        throw error;
      }
      const id = confirmedStreamMessage(result, channel);
      if (!id?.trim()) throw Error("Unconfirmed Slack stream");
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
      await stopSlackStream(route, channel, id);
    },
  };
}
