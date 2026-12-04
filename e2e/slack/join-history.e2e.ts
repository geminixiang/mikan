import { describe, expect, it } from "vitest";
import { loadContextOrSkip } from "./helpers/client.js";
import {
  LOCAL_DELIVERY_TIMEOUT_MS,
  nowSeconds,
  postMessage,
  summarizeMessage,
  waitForBotReply,
  waitForLocalLogMessage,
} from "./helpers/slack.js";

const ctx = loadContextOrSkip();

describe.skipIf(!ctx)("Slack channel join", () => {
  if (!ctx) return;
  const { client, env } = ctx;

  it.skipIf(!env.mikanBotUserId)(
    "S-025 mikan reads messages and thread replies posted before it was invited",
    async () => {
      const botUserId = env.mikanBotUserId;
      if (!botUserId) return;
      const suffix = Date.now().toString(36);
      const code = `QA_PREJOIN_${suffix.toUpperCase()}`;
      const created = await client.conversations.create({ name: `qa-join-${suffix}` });
      const channel = created.channel?.id;
      if (!channel) throw new Error("conversations.create returned no channel");
      try {
        const earlierTs = await postMessage(
          client,
          channel,
          `Before mikan joined, we agreed the release code name is ${code}.`,
        );
        const replyTs = await postMessage(
          client,
          channel,
          `In the thread: the demo deadline is ${code}-FRIDAY.`,
          earlierTs,
        );
        let recorded = false;
        for (let attempt = 1; attempt <= 3 && !recorded; attempt++) {
          if (attempt > 1) await client.conversations.kick({ channel, user: botUserId });
          await client.conversations.invite({ channel, users: botUserId });
          recorded = await waitForLocalLogMessage({
            workingDir: env.workingDir,
            channel,
            ts: earlierTs,
            timeoutMs: LOCAL_DELIVERY_TIMEOUT_MS,
            pollMs: env.pollMs,
          });
        }
        expect(
          recorded,
          "the message posted before the invite is not in the office log after three invites; another Socket Mode client may have taken the join events",
        ).toBe(true);
        const recordedReply = await waitForLocalLogMessage({
          workingDir: env.workingDir,
          channel,
          ts: replyTs,
          timeoutMs: LOCAL_DELIVERY_TIMEOUT_MS,
          pollMs: env.pollMs,
        });
        expect(
          recordedReply,
          "the thread reply posted before the invite is not in the office log",
        ).toBe(true);

        const startedAt = nowSeconds();
        const rootTs = await postMessage(
          client,
          channel,
          `<@${botUserId}> What release code name did we agree on before you joined? Answer with the code only.`,
        );
        const reply = await waitForBotReply({
          client,
          channel,
          botUserId,
          rootTs,
          startedAt,
          timeoutMs: env.timeoutMs,
          pollMs: env.pollMs,
          textIncludes: code,
        });
        expect(reply, `no reply from mikan containing ${code}`).not.toBeNull();
        console.log(`mikan reply ts=${reply!.ts}: ${summarizeMessage(reply!)}`);
      } finally {
        await client.conversations.archive({ channel }).catch(() => undefined);
      }
    },
    240_000,
  );
});
