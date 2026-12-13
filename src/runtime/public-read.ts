import type { PersonalInvocation } from "./types.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";

interface PublicReadAdmission {
  workId: string;
  current(): boolean;
  matches(instance: string, conversation: number): Promise<boolean> | boolean;
}
export function publicReadTools(
  engine: PersonalInvocation,
  select: (
    current: () => boolean,
  ) => { publicActions(): { topStoryIds(): Promise<readonly number[]> } } | undefined,
) {
  return (admission: PublicReadAdmission): ToolRegistration =>
    engine.wrap({
      name: "public_hackernews_top_story_ids",
      description: "Read the current top story IDs from public Hacker News.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async (args, _api, { abortSignal }) => {
        const occurrence = engine.currentOccurrence(),
          task = engine.currentTask();
        const current = () =>
          !!occurrence &&
          task !== undefined &&
          !abortSignal?.aborted &&
          engine.currentOccurrence() === occurrence &&
          engine.currentTask() === task &&
          admission.current();
        if (
          !current() ||
          !args ||
          typeof args !== "object" ||
          Array.isArray(args) ||
          Reflect.ownKeys(args).length
        )
          throw Error("Public read unavailable");
        const proof = await engine.proof(abortSignal);
        if (
          !proof ||
          proof.occurrence !== occurrence ||
          proof.workId !== admission.workId ||
          !(await admission.matches(proof.instance, proof.conversation)) ||
          !current()
        )
          throw Error("Public read unavailable");
        const boundPublicWork = select(current);
        if (!boundPublicWork) throw Error("Public read unavailable");
        const ids = await boundPublicWork.publicActions().topStoryIds();
        if (
          !current() ||
          !(await admission.matches(proof.instance, proof.conversation)) ||
          !current()
        )
          throw Error("Public read unavailable");
        return { output: [{ type: "text", text: JSON.stringify(ids) }], details: undefined };
      },
    });
}
