import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { isThinkingLevel, THINKING_LEVELS } from "../../settings/index.js";
import { commandMatcher } from "./manifest.js";
import type { CommandContext, CommandHandler, ModelRegistry, ParsedModelCommand } from "./types.js";
import { replySummary } from "./utils.js";

const QUOTED_THINKING_LEVELS = THINKING_LEVELS.map((level) => `\`${level}\``);
const THINKING_LEVEL_CHOICES = `${QUOTED_THINKING_LEVELS.slice(0, -1).join("、")} 或 ${QUOTED_THINKING_LEVELS.at(-1)}`;

const matchModel = commandMatcher("model");

export function parseModelCommand(text: string): ParsedModelCommand | null {
  const args = matchModel(text);
  if (!args) return null;

  if (!args.length) return {};
  const [spec] = args;
  if (args.length !== 1 || spec === undefined) return { error: "invalid_spec" };
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) return { error: "invalid_spec" };

  const provider = spec.slice(0, slash);
  const model = spec.slice(slash + 1);
  const colon = model.lastIndexOf(":");
  if (colon < 0) return { provider, model };
  if (colon === 0 || colon === model.length - 1) return { error: "invalid_spec" };
  const suffix = model.slice(colon + 1);
  return {
    provider,
    model: model.slice(0, colon),
    modelCandidate: model,
    thinkingLevelCandidate: suffix,
    thinkingLevel: isThinkingLevel(suffix) ? suffix : undefined,
  };
}

function formatModelSpec(
  provider: string,
  model: string,
  thinkingLevel?: ModelThinkingLevel,
): string {
  return `${provider}/${model}${thinkingLevel ? `:${thinkingLevel}` : ""}`;
}

const USAGE_EXAMPLE = "Example: `/pi-model anthropic/claude-sonnet-4-6:off`";

export class ModelCommandHandler implements CommandHandler {
  constructor(private readonly modelRegistry: ModelRegistry) {}
  async tryHandle(context: CommandContext): Promise<boolean> {
    const parsed = parseModelCommand(context.commandText);
    if (!parsed) return false;

    const lines = this.modelSummary(context, parsed);
    if (lines) await replySummary(context, "Model", lines);
    return true;
  }

  private modelSummary(context: CommandContext, parsed: ParsedModelCommand) {
    if (parsed.error)
      return ["無效的模型參數，請使用 `provider/model[:thinking]`。", USAGE_EXAMPLE];
    const settings = context.services.settings;
    if (!settings) return;
    const { provider, model, modelCandidate } = parsed;
    if (!provider || !model) {
      const current = settings.readModel();
      return [
        `Current: \`${formatModelSpec(current.provider, current.model, current.thinkingLevel)}\``,
        "",
        "Usage: `/pi-model provider/model[:thinking]`",
        USAGE_EXAMPLE,
      ];
    }

    let modelId = modelCandidate ?? model;
    let thinkingLevel: ModelThinkingLevel | undefined;
    if (!this.modelRegistry.find(provider, modelId)) {
      if (parsed.thinkingLevelCandidate && !parsed.thinkingLevel)
        return [`未知的 thinking level，請使用 ${THINKING_LEVEL_CHOICES}。`, USAGE_EXAMPLE];
      if (!modelCandidate || !this.modelRegistry.find(provider, model))
        return [
          `找不到模型：\`${formatModelSpec(provider, model, parsed.thinkingLevel)}\``,
          "請確認 provider/model 名稱，或先在 pi models.json 註冊自訂模型。",
        ];
      modelId = model;
      thinkingLevel = parsed.thinkingLevel;
    }

    if (!context.services.runtime)
      return ["Model command is not configured correctly on the server. Please try again later."];
    if (!settings.applyModel(provider, modelId, thinkingLevel))
      return ["目前這個 conversation 有執行中的工作，請等它完成或先 `/stop` 後再切換模型。"];
    return [
      `Switched: \`${formatModelSpec(provider, modelId, thinkingLevel)}\``,
      "下一則訊息會使用新模型。",
    ];
  }
}
