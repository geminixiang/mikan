import { Type } from "typebox";
import { basename, extname, posix } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { getOrThrow, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { optionalString, bindHostTool, textToolResult } from "./host-fn-tool.js";

const attachSchema = Type.Object({
  label: Type.String({ description: "Brief description of what you're sharing (shown to user)" }),
  path: Type.String({ description: "Path to the file to attach" }),
  title: optionalString("Title for the file (defaults to filename)"),
});

type UploadFile = (
  filePath: string,
  title: string,
  task: number,
  context: Context,
) => Promise<void>;

export function createAttachTool() {
  const { tool, setFn } = bindHostTool<UploadFile, typeof attachSchema>(
    {
      name: "attach",
      description:
        "Attach a file to your response. Use this to share files, images, or documents with the user. Only files within the current workspace can be attached. Use a workspace-relative path.",
      parameters: attachSchema,
    },
    "Upload function not configured",
    async (upload, { path, title }, api, context) => {
      context.abortSignal?.throwIfAborted();
      const base = basename(path);
      const ext = extname(base);
      const fileName = title ? (ext && !title.endsWith(ext) ? `${title}${ext}` : title) : base;
      await upload(path, fileName, api.taskId, context);
      return textToolResult(`Attached file: ${fileName}`);
    },
  );
  return { tool, setUploadFunction: setFn };
}

function hasParentTraversal(path: string): boolean {
  return path.split(/[\\/]/).some((segment) => segment === "..");
}

export function normalizeAttachRuntimePath(filePath: string, runtimeWorkspaceRoot: string): string {
  if (!posix.isAbsolute(runtimeWorkspaceRoot) || filePath.includes("\0"))
    throw new Error("Cannot attach files: invalid workspace path");
  if (hasParentTraversal(filePath)) {
    throw new Error("Cannot attach files: parent-directory traversal is not allowed");
  }

  const runtimeRoot = posix.resolve(runtimeWorkspaceRoot);
  const runtimePath = posix.resolve(runtimeRoot, filePath);
  const runtimeRelativePath = posix.relative(runtimeRoot, runtimePath);
  if (
    !runtimeRelativePath ||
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
  context: Context,
): Promise<Uint8Array> {
  if (!env) throw new Error("No execution environment: the run has not resolved its workspace");
  const reader = getOrThrow(await env.openBinaryReader(runtimePath, { noFollow: true }, context));
  try {
    const { size } = getOrThrow(await reader.info(context));
    if (size > 100 * 1024 * 1024) throw new Error("Attachment exceeds 100 MiB");
    return getOrThrow(await reader.read(0, size, context));
  } finally {
    await reader.close(BACKGROUND_CONTEXT);
  }
}
