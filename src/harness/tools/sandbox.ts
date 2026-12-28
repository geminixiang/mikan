import { defineTool } from "@earendil-works/pi-durable";
import { Type, type Static } from "typebox";
import type { ResourceLimits } from "../../sandbox/types.js";
import {
  optionalString,
  choiceParameter,
  LABEL_PARAMETER,
  textToolResult,
} from "./host-fn-tool.js";

const sandboxSchema = Type.Object({
  label: LABEL_PARAMETER,
  action: choiceParameter(
    ["status", "set"],
    "Use status to inspect current limits, or set to apply temporary limits.",
  ),
  cpus: optionalString("CPU limit for action=set, for example '0.5', '1', or '2'."),
  memory: optionalString("Docker memory limit for action=set, for example '512m', '1g', or '4g'."),
});

type SandboxToolParams = Static<typeof sandboxSchema>;

interface SandboxToolController {
  resourceController?: {
    getLimitStatus(): { limits?: ResourceLimits };
    setLimits(limits: ResourceLimits): Promise<{ limits?: ResourceLimits }>;
  };
}
export function createSandboxTool(controller: SandboxToolController) {
  const tool = defineTool({
    name: "sandbox",
    executionMode: "sequential",
    description:
      "Inspect or temporarily set CPU/memory limits for the foreground sandbox used by this turn. Detached jobs run in separate containers. Limits are cleared when the sandbox stops.",
    parameters: sandboxSchema,
    execute: async (params, _api, { abortSignal: signal }) => {
      signal?.throwIfAborted();
      if (!controller.resourceController) {
        throw new Error("Sandbox limits are not configured");
      }

      if (params.action === "set") {
        const limits = normalizeLimits(params);
        const status = await controller.resourceController.setLimits(limits);
        return textToolResult(
          `Updated sandbox limits for this sandbox: ${formatLimits(status.limits)}. These temporary limits are cleared when the sandbox runtime stops.`,
        );
      }

      const status = controller.resourceController.getLimitStatus();
      return textToolResult(`Sandbox limits for this sandbox: ${formatLimits(status.limits)}.`);
    },
  });
  return { tool };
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
