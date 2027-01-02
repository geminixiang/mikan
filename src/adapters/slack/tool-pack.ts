import type { PlatformName } from "../../office/types.js";
import type { PlatformToolPack, PlatformToolPackFactory } from "../../harness/tools/types.js";
import { createSlackBlockKitTool, SLACK_BLOCKKIT_TOOL } from "./tools/blockkit.js";
import { rejectedWrite } from "./confirm-delivery.js";
import type { PlatformSlackOps, SlackToolInvocation } from "./types.js";

export function slackToolPackFactory(
  platform: PlatformName,
  ops: PlatformSlackOps,
): PlatformToolPackFactory | undefined {
  if (platform !== "slack") return undefined;
  return (invocation) => createSlackToolPack(ops, invocation);
}

export function createSlackToolPack(
  ops: PlatformSlackOps,
  invocation: () => SlackToolInvocation | undefined,
): PlatformToolPack {
  const { tool: blockkitTool, setSlackBlockKitOps } = createSlackBlockKitTool();

  return {
    tools: [blockkitTool],
    finalResponseTools: [SLACK_BLOCKKIT_TOOL],
    bindRun() {
      const blockKit = invocation()?.blockKit;
      if (arguments.length || invocation()?.platformName !== "slack" || !blockKit) {
        setSlackBlockKitOps(null);
        return;
      }
      const unconfirmed = new Set<string>();
      async function write<T>(message: object, send: () => Promise<T>) {
        const key = JSON.stringify(message);
        if (unconfirmed.has(key))
          throw new Error(
            "This Slack write is unconfirmed. Check the conversation before trying again.",
          );
        unconfirmed.add(key);
        try {
          const result = await send();
          unconfirmed.delete(key);
          return result;
        } catch (error) {
          if (rejectedWrite(error)) unconfirmed.delete(key);
          throw error;
        }
      }
      setSlackBlockKitOps({
        resolveMentions: (text) => ops.resolveMentions(text),
        postBlocks: (args) =>
          write(args, async () => {
            const posted = await ops.postBlocks(blockKit, args);
            blockKit.confirmed(posted.ts);
            return posted;
          }),
        updateBlocks: async (args) => {
          if (!blockKit.owns(args.ts)) {
            throw new Error("slack_blockkit can only update messages posted by this tool");
          }
          await write(args, () => ops.updateBlocks(blockKit, args));
        },
      });
    },
  };
}
