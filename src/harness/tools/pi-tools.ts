import type { ToolExecutionApi, ToolRegistration } from "@earendil-works/pi-durable";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { withLabelParameter, withoutLabel } from "./host-fn-tool.js";

function labelTool(
  tool: ToolRegistration,
  presence: "required" | "optional",
  check?: (api: ToolExecutionApi) => void,
): ToolRegistration {
  return {
    ...tool,
    parameters: withLabelParameter(tool.parameters, presence),
    execute: async (args, api, context) => {
      check?.(api);
      return tool.execute(withoutLabel(args), api, context);
    },
  };
}

export function withRequiredLabel(tool: ToolRegistration): ToolRegistration {
  return labelTool(tool, "required");
}

function sandboxTool(tool: ToolRegistration): ToolRegistration {
  return labelTool(tool, "optional", (api) => {
    if (!api.env) {
      throw new Error(`Tool ${tool.name} requires an execution env; supply an authorized one.`);
    }
  });
}

let photonImages: Promise<ImageProcessor> | undefined;

export const IMAGE_PROCESSOR: ImageProcessor = {
  prepare: async (bytes, mimeType, limits) => {
    photonImages ??= createNodePhotonImages().catch((error: unknown) => {
      photonImages = undefined;
      throw error;
    });
    return (await photonImages).prepare(bytes, mimeType, limits);
  },
};

export function createSandboxTools(): ToolRegistration[] {
  const bash = createBashTool({
    prepare: (execution, api) => {
      if (api.env) execution.cwd = api.env.cwd;
    },
  });
  return [
    sandboxTool(createReadTool({ images: IMAGE_PROCESSOR })),
    sandboxTool(createWriteTool()),
    sandboxTool(createEditTool()),
    sandboxTool(bash),
  ];
}
