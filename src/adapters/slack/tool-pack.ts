import type { PlatformToolPack } from "../../harness/tools/types.js";
import { createSlackBlockKitTool, SLACK_BLOCKKIT_TOOL } from "./tools/blockkit.js";
import type { PlatformSlackOps } from "./types.js";

export function createSlackToolPack(ops: PlatformSlackOps): PlatformToolPack {
  const { tool: blockkitTool, setSlackBlockKitOps } = createSlackBlockKitTool();

  return {
    tools: [blockkitTool],
    finalResponseTools: [SLACK_BLOCKKIT_TOOL],
    bindRun({ conversationId, platformName, threadTs }) {
      if (platformName !== "slack") {
        setSlackBlockKitOps(null);
        return;
      }
      setSlackBlockKitOps({
        resolveMentions: (text) => ops.resolveMentions(text),
        postBlocks: (args) => ops.postBlocks(conversationId, { ...args, threadTs }),
        updateBlocks: async (args) => {
          if (!ops.ownsBlockKitMessage(conversationId, args.ts, threadTs)) {
            throw new Error("slack_blockkit can only update messages posted by this tool");
          }
          await ops.updateBlocks(conversationId, { ...args, threadTs });
        },
      });
    },
  };
}
