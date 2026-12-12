import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { basename, extname, posix } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";

const attachSchema = Type.Object({
  label: Type.String({ description: "Brief description of what you're sharing (shown to user)" }),
  path: Type.String({ description: "Path to the file to attach" }),
  title: Type.Optional(Type.String({ description: "Title for the file (defaults to filename)" })),
});

export function createAttachTool(): {
  tool: ToolRegistration<typeof attachSchema>;
  setUploadFunction: (fn: (filePath: string, title: string, task: number) => Promise<void>) => void;
} {
  let uploadFn: ((filePath: string, title: string, task: number) => Promise<void>) | null = null;

  const tool: ToolRegistration<typeof attachSchema> = {
    name: "attach",
    description:
      "Attach a file to your response. Use this to share files, images, or documents with the user. Only files from /workspace/ can be attached.",
    parameters: attachSchema,
    execute: async (
      { path, title }: { label: string; path: string; title?: string },
      api,
      { abortSignal: signal },
    ) => {
      if (!uploadFn) {
        throw new Error("Upload function not configured");
      }

      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }

      const base = basename(path);
      const ext = extname(base);
      const fileName = title ? (ext && !title.endsWith(ext) ? `${title}${ext}` : title) : base;

      await uploadFn(path, fileName, api.taskId);

      return {
        output: [{ type: "text" as const, text: `Attached file: ${fileName}` }],
        details: undefined,
      };
    },
  };

  return {
    tool,
    setUploadFunction: (fn) => {
      uploadFn = fn;
    },
  };
}

function hasParentTraversal(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => segment === "..");
}

export function normalizeAttachRuntimePath(
  filePath: string,
  runtimeWorkspaceRoot: string,
  cwd: string,
): string {
  if (hasParentTraversal(filePath)) {
    throw new Error("Cannot attach files: parent-directory traversal is not allowed");
  }

  const runtimeRoot = posix.resolve(runtimeWorkspaceRoot);
  const runtimePath = posix.resolve(cwd, filePath);
  const runtimeRelativePath = posix.relative(runtimeRoot, runtimePath);
  if (
    runtimeRelativePath === ".." ||
    runtimeRelativePath.startsWith("../") ||
    posix.isAbsolute(runtimeRelativePath)
  ) {
    throw new Error("Cannot attach files: path must be within the runtime workspace");
  }
  return runtimePath;
}

export async function readRuntimeFile(
  env: ExecutionEnv | undefined,
  runtimePath: string,
): Promise<Uint8Array> {
  if (!env) throw new Error("No execution environment: the run has not resolved its sandbox");
  const reader = getOrThrow(
    await env.openBinaryReader(runtimePath, { noFollow: true }, BACKGROUND_CONTEXT),
  );
  try {
    const { size } = getOrThrow(await reader.info(BACKGROUND_CONTEXT));
    if (size > 100 * 1024 * 1024) throw new Error("Attachment exceeds 100 MiB");
    return getOrThrow(await reader.read(0, size, BACKGROUND_CONTEXT));
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}
