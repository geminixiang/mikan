import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { LABEL_PARAMETER } from "./host-fn-tool.js";

export const GENERATE_IMAGE_TOOL = "generate_image";

const schema = Type.Object({
  label: LABEL_PARAMETER,
  prompt: Type.String({ description: "Description of the image to generate" }),
  size: Type.Optional(Type.String({ description: "Requested image size, for example 1024x1024" })),
  quality: Type.Optional(
    Type.String({ description: "Requested image quality, for example low, medium, or high" }),
  ),
});

const ImageResponseSchema = Type.Object({
  data: Type.Optional(Type.Array(Type.Object({ b64_json: Type.Optional(Type.String()) }))),
  error: Type.Optional(Type.Object({ message: Type.Optional(Type.String()) })),
});

function readImageResponse(text: string): Static<typeof ImageResponseSchema> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return Value.Check(ImageResponseSchema, parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

interface CreateGenerateImageToolOptions {
  model: Model<Api>;
  getApiKey: () => Promise<string | undefined>;
  outputDir: string;
}

export function createGenerateImageTool(options: CreateGenerateImageToolOptions): {
  tool: ToolRegistration<typeof schema>;
  setUploadFunction: (
    fn: (content: Uint8Array, name: string, task: number) => Promise<void>,
  ) => void;
} {
  let uploadFn: ((content: Uint8Array, name: string, task: number) => Promise<void>) | null = null;

  return {
    tool: {
      name: GENERATE_IMAGE_TOOL,
      description:
        "Generate an image with the configured model provider and attach it to the response.",
      parameters: schema,
      execute: async (params, api, { abortSignal: signal }) => {
        const send = uploadFn;
        if (!send) throw new Error("Upload function not configured");
        if (!options.model.baseUrl)
          throw new Error("Image generation requires a configured model baseUrl");
        const apiKey = await options.getApiKey();
        if (!apiKey) throw new Error(`No API key configured for ${options.model.provider}`);

        const response = await fetch(
          `${options.model.baseUrl.replace(/\/$/, "")}/images/generations`,
          {
            method: "POST",
            signal,
            headers: {
              ...options.model.headers,
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: options.model.id,
              prompt: params.prompt,
              size: params.size || undefined,
              quality: params.quality || undefined,
              response_format: "b64_json",
            }),
          },
        );
        const body = readImageResponse(await response.text());
        if (!response.ok) {
          throw new Error(
            `Image generation with model "${options.model.id}" failed: ` +
              (body?.error?.message ?? `HTTP ${response.status}`),
          );
        }
        const encoded = body?.data?.[0]?.b64_json;
        if (!encoded) throw new Error("Image generation response contained no image");

        const fileName = `generated-${randomUUID()}.png`;
        const filePath = join(options.outputDir, fileName);
        const image = Buffer.from(encoded, "base64");
        await writeFile(filePath, image, { flag: "wx", mode: 0o600 });
        await send(image, fileName, api.taskId);

        return {
          output: [{ type: "text" as const, text: `Generated and attached image: ${fileName}` }],
          details: { fileName },
        };
      },
    },
    setUploadFunction: (fn) => {
      uploadFn = fn;
    },
  };
}
