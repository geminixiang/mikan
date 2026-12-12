import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Office } from "./types.js";
import { applyConversationSettings } from "../settings/apply.js";
import {
  isThinkingLevel,
  resolveConversationSettings,
  setSlackConversationAutoReply,
  slackConversationAutoReplyMode,
} from "../settings/index.js";
export interface SettingsInstruction {
  family: "model" | "autoreply";
  args: readonly string[];
  registered(provider: string, model: string): boolean;
  refresh(): boolean;
}
export function boundCommandSettings(
  office: Office,
  instruction: SettingsInstruction,
  current: () => void,
) {
  const { family, args } = instruction;
  let applied = false;
  function claim() {
    if (applied) throw new Error("Settings command already applied");
    applied = true;
  }
  return Object.freeze({
    readModel() {
      current();
      if (arguments.length || family !== "model" || args.length)
        throw new Error("Not a model query");
      const { provider, model, thinkingLevel } = resolveConversationSettings(office);
      return { provider, model, thinkingLevel };
    },
    applyModel(provider: string, model: string, thinkingLevel?: ModelThinkingLevel) {
      current();
      const spec = provider + "/" + model;
      if (
        arguments.length > 3 ||
        provider.includes("/") ||
        family !== "model" ||
        args.length !== 1 ||
        args[0] !== spec + (thinkingLevel ? ":" + thinkingLevel : "") ||
        !instruction.registered(provider, model) ||
        (thinkingLevel !== undefined &&
          (!isThinkingLevel(thinkingLevel) ||
            instruction.registered(provider, model + ":" + thinkingLevel)))
      )
        throw new Error("Not the admitted model selection");
      claim();
      return applyConversationSettings({ refreshConversation: instruction.refresh }, office, {
        provider,
        model,
        thinkingLevel,
      }).ok;
    },
    autoReply() {
      current();
      const mode = args[0]?.toLowerCase();
      if (
        arguments.length ||
        office.address.platform !== "slack" ||
        family !== "autoreply" ||
        args.length !== 1 ||
        (mode !== "on" && mode !== "off" && mode !== "jev")
      )
        throw new Error("Not the admitted Slack reply mode");
      claim();
      setSlackConversationAutoReply(office, mode);
      return slackConversationAutoReplyMode(office);
    },
  });
}
