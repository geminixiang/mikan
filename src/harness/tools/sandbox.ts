import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import type { OfficeAddress } from "../../office/types.js";
import type { ResourceLimits, SandboxResourceController } from "../../sandbox/types.js";
import { officeKey } from "../../office/index.js";
import { LABEL_PARAMETER } from "./host-fn-tool.js";

const sandboxSchema = Type.Object({
  label: LABEL_PARAMETER,
  action: Type.Union([Type.Literal("status"), Type.Literal("set")], {
    description: "Use status to inspect current limits, or set to apply temporary limits.",
  }),
  cpus: Type.Optional(
    Type.String({
      description: "CPU limit for action=set, for example '0.5', '1', or '2'.",
    }),
  ),
  memory: Type.Optional(
    Type.String({
      description: "Docker memory limit for action=set, for example '512m', '1g', or '4g'.",
    }),
  ),
});

interface SandboxToolParams {
  label: string;
  action: "status" | "set";
  cpus?: string;
  memory?: string;
}

interface SandboxToolContext {
  userId: string;
  address: OfficeAddress;
}

interface SandboxToolController {
  resourceController?: Pick<SandboxResourceController, "getLimitStatus" | "setLimits">;
}

export function createSandboxTool(controller: SandboxToolController): {
  tool: ToolRegistration<typeof sandboxSchema>;
  setSandboxContext: (context: SandboxToolContext) => void;
} {
  let sandboxContext: SandboxToolContext | null = null;

  const tool: ToolRegistration<typeof sandboxSchema> = {
    name: "sandbox",
    executionMode: "sequential",
    description:
      "Inspect or temporarily set CPU/memory limits for this conversation's sandbox, where runs without credentials and background jobs execute. A run with the sender's own credentials uses a separate sandbox that this tool does not change. Limits are cleared when the sandbox stops.",
    parameters: sandboxSchema,
    execute: async (params: SandboxToolParams, _api, { abortSignal: signal }) => {
      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }
      if (!sandboxContext) {
        throw new Error("Sandbox context not configured");
      }
      if (!controller.resourceController) {
        throw new Error("Sandbox limits are not configured");
      }

      const containerKey = officeKey(sandboxContext.address);

      if (params.action === "set") {
        const limits = normalizeLimits(params);
        const status = await controller.resourceController.setLimits(containerKey, limits);
        return textResult(
          `Updated sandbox limits for ${containerKey}: ${formatLimits(status.limits)}. These temporary limits are cleared when the sandbox runtime stops.`,
        );
      }

      const status = controller.resourceController.getLimitStatus(containerKey);
      return textResult(`Sandbox limits for ${containerKey}: ${formatLimits(status.limits)}.`);
    },
  };

  return {
    tool,
    setSandboxContext: (context: SandboxToolContext) => {
      sandboxContext = context;
    },
  };
}

function normalizeLimits(params: SandboxToolParams): ResourceLimits {
  const cpus = normalizeLimitValue("cpus", params.cpus);
  const memory = normalizeLimitValue("memory", params.memory);
  if (!cpus && !memory) {
    throw new Error("action=set requires cpus and/or memory");
  }
  return { ...(cpus ? { cpus } : {}), ...(memory ? { memory } : {}) };
}

function normalizeLimitValue(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (!/^[A-Za-z0-9_.-]+$/.test(trimmed)) {
    throw new Error(`${name} must not contain whitespace or shell metacharacters`);
  }
  return trimmed;
}

function formatLimits(limits: ResourceLimits | undefined): string {
  return `CPU ${limits?.cpus ?? "unlimited"} / Memory ${limits?.memory ?? "unlimited"}`;
}

function textResult(text: string): {
  output: Array<{ type: "text"; text: string }>;
  details: undefined;
} {
  return { output: [{ type: "text", text }], details: undefined };
}
