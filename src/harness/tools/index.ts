import { createAttachTool, normalizeAttachRuntimePath, readRuntimeFile } from "./attach.js";
import { platformThreadOf } from "../../sessions/session-key.js";
import { posix } from "node:path";
import type { createEventTool } from "./event.js";
import { createGenerateImageTool } from "./generate-image.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { createSandboxTools } from "./pi-tools.js";
import { withSecretRedaction } from "./secret-redaction.js";
import { createSubagentTool } from "./subagent.js";
import type { MikanToolContext } from "../types.js";
import { createJevTool } from "./jev.js";
import { createReactTool } from "./react.js";
import { createSandboxTool } from "./sandbox.js";
import { createWebFetchTool } from "./web-fetch.js";
import type { MikanToolRunContext, PlatformInvocation, PlatformToolPackFactory } from "./types.js";

export function platformToolBindings(factories: readonly PlatformToolPackFactory[] = []) {
  let current: PlatformInvocation | undefined;
  const packs = factories.map((create) => create(() => current));
  return {
    packs,
    activate(invocation: PlatformInvocation) {
      current = Object.freeze({ ...invocation });
      for (const pack of packs) pack.bindRun();
    },
  };
}

export function createMikanTools(
  toolContext: MikanToolContext,
  event: ReturnType<typeof createEventTool>,
  sandboxController: Parameters<typeof createSandboxTool>[0],
  platform = platformToolBindings(),
  imageGeneration?: Parameters<typeof createGenerateImageTool>[0],
): {
  tools: ToolRegistration[];
  bindRun: (ctx: MikanToolRunContext) => void;
} {
  const { tool: attachTool, setUploadFunction } = createAttachTool();
  const managed = !toolContext.projectOnly;
  const imageTool =
    managed && imageGeneration ? createGenerateImageTool(imageGeneration) : undefined;
  const reaction = managed ? createReactTool() : undefined;
  const { tool: eventTool, setEventContext } = event;
  return {
    tools: [
      ...createSandboxTools(),
      ...(managed ? [eventTool, createSandboxTool(sandboxController).tool] : []),
      attachTool,
      ...(imageTool ? [imageTool.tool] : []),
      ...(reaction ? [reaction.tool] : []),
      createJevTool(),
      createWebFetchTool(),
      createSubagentTool(toolContext),
      ...platform.packs.flatMap((pack) => pack.tools),
    ].map(withSecretRedaction),
    bindRun: ({
      message,
      responder,
      platformName,
      platformScope,
      runtimeWorkspaceRoot,
      schedule,
    }) => {
      const { address, userId } = message;
      const suffix = platformThreadOf(message.sessionKey);
      const discordReply =
        platformName === "discord" && (message.conversationKind === "direct" || !message.threadTs);
      if (managed)
        setEventContext({
          platform: platformName,
          conversationId: address.conversationId,
          conversationKind: message.conversationKind,
          thread: discordReply ? undefined : suffix,
          parentMessageId: discordReply ? suffix : undefined,
          userId,
          schedule,
        });
      setUploadFunction(async (filePath, title, task, context) => {
        const { abortSignal } = context;
        let runtimePath: string, bytes: Uint8Array;
        try {
          runtimePath = normalizeAttachRuntimePath(filePath, runtimeWorkspaceRoot);
          bytes = await readRuntimeFile(toolContext.env(), runtimePath, context);
        } catch (error) {
          abortSignal?.throwIfAborted();
          responder.attachmentRefused?.();
          throw error;
        }
        abortSignal?.throwIfAborted();
        await responder.attachBytes(bytes, posix.basename(runtimePath), title, task);
      });
      imageTool?.setUploadFunction((content, name, task) =>
        responder.attachBytes(content, name, name, task),
      );
      reaction?.setReactFunction(responder.react ? (emoji) => responder.react!(emoji) : null);
      platform.activate({
        githubIssue: platformScope?.githubIssue,
        platformName,
        blockKit: platformScope?.blockKit,
      });
    },
  };
}
