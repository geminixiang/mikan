import type { Api, Model } from "@earendil-works/pi-ai";
import { createAttachTool, normalizeAttachRuntimePath, readRuntimeFile } from "./attach.js";
import { posix } from "node:path";
import { officeKey } from "../../office/index.js";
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
  imageGeneration?: {
    model: Model<Api>;
    getApiKey: () => Promise<string | undefined>;
    outputDir: string;
  },
): {
  tools: ToolRegistration[];
  bindRun: (ctx: MikanToolRunContext) => void;
} {
  const { tool: attachTool, setUploadFunction } = createAttachTool();
  const imageTool = imageGeneration ? createGenerateImageTool(imageGeneration) : undefined;
  const { tool: reactTool, setReactFunction } = createReactTool();
  const jevTool = createJevTool();
  const { tool: eventTool, setEventContext } = event;
  const { tool: sandboxTool } = createSandboxTool(sandboxController);
  const packTools = platform.packs.flatMap((pack) => pack.tools);
  return {
    tools: [
      ...createSandboxTools(),
      eventTool,
      sandboxTool,
      attachTool,
      ...(imageTool ? [imageTool.tool] : []),
      reactTool,
      jevTool,
      createWebFetchTool(),
      createSubagentTool(toolContext),
      ...packTools,
    ].map(withSecretRedaction),
    bindRun: ({ message, responder, platformName, runtimeWorkspaceRoot, personalWorkspace }) => {
      const { address, userId } = message;
      setEventContext({
        platform: platformName,
        conversationId: address.conversationId,
        conversationKind: message.conversationKind,
        userId,
      });
      setUploadFunction(async (filePath, title, task) => {
        let runtimePath: string, bytes: Uint8Array;
        try {
          runtimePath = normalizeAttachRuntimePath(
            filePath,
            personalWorkspace ?? runtimeWorkspaceRoot,
            personalWorkspace ?? posix.join(runtimeWorkspaceRoot, officeKey(address)),
          );
          bytes = await readRuntimeFile(toolContext.env(), runtimePath);
        } catch (error) {
          responder.attachmentRefused?.();
          throw error;
        }
        await responder.attachBytes(bytes, posix.basename(runtimePath), title, task);
      });
      imageTool?.setUploadFunction((content, name, task) =>
        responder.attachBytes(content, name, name, task),
      );
      setReactFunction(responder.react ? (emoji) => responder.react!(emoji) : null);
      platform.activate({
        githubIssue: message.githubIssue,
        platformName,
        blockKit: message.blockKit,
      });
    },
  };
}
