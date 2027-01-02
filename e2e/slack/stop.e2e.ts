import { describe, expect, it } from "vitest";
import { loadContextOrSkip } from "./helpers/client.js";
import {
  LOCAL_DELIVERY_TIMEOUT_MS,
  nowSeconds,
  postLocallyDeliveredMessage,
  postMessage,
  sleep,
  summarizeMessage,
  waitForRecentBotReply,
} from "./helpers/slack.js";

const ctx = loadContextOrSkip();

describe.skipIf(!ctx || !ctx.env.mikanBotUserId)("Slack stop", () => {
  if (!ctx || !ctx.env.mikanBotUserId) return;
  const { client, env } = ctx;
  const botUserId = ctx.env.mikanBotUserId;

  it("S-008 mikan acknowledges stop", async () => {
    const startedAt = nowSeconds();
    await postLocallyDeliveredMessage({
      client,
      channel: env.channel,
      stateDir: env.stateDir,
      timeoutMs: LOCAL_DELIVERY_TIMEOUT_MS,
      pollMs: env.pollMs,
      maxAttempts: 1,
      text: (marker) =>
        `<@${botUserId}> ${marker} e2e stop 測試：請使用 bash 在前景執行 sleep 60（不要用 bash_background），在等待期間不要先回覆完成。`,
    });
    await sleep(Math.min(8_000, Math.max(2_000, env.pollMs * 2)));
    const stopTs = await postMessage(client, env.channel, `<@${botUserId}> stop`);
    const reply = await waitForRecentBotReply({
      client,
      channel: env.channel,
      botUserId,
      startedAt,
      afterTs: stopTs,
      timeoutMs: Math.max(env.timeoutMs, 45_000),
      pollMs: env.pollMs,
      textMatches: /^_?Stopped\._?$/,
    });
    expect(reply, "no stop acknowledgement from mikan").not.toBeNull();
    console.log(`stop reply ts=${reply!.ts}: ${summarizeMessage(reply!)}`);
  });
});
