import type { PersonalInvocation, ConnectPublicReads, PublicReadProof } from "./types.js";
import type { ToolRegistration } from "@earendil-works/pi-durable";

interface PublicReadAdmission {
  workId: string;
  current(): boolean;
  matches(instance: string, conversation: number): Promise<boolean> | boolean;
}
export function publicReadTools(engine: PersonalInvocation) {
  const issued = new WeakMap<object, PublicReadProof>();
  let bind: ReturnType<Parameters<ConnectPublicReads>[0]> | undefined;
  const connect: ConnectPublicReads = (install) => {
    if (bind) throw Error("Public read authority already mounted");
    bind = install((work) => issued.get(work));
  };
  function tool(admission: PublicReadAdmission): ToolRegistration {
    return engine.wrap({
      name: "public_hackernews_top_story_ids",
      description: "Read up to 50 top story IDs from public Hacker News.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async (args, _api, { abortSignal }) => {
        const occurrence = engine.currentOccurrence(),
          task = engine.currentTask(),
          work = Object.freeze({});
        const current = () =>
          issued.has(work) &&
          !!occurrence &&
          task !== undefined &&
          !abortSignal?.aborted &&
          engine.currentOccurrence() === occurrence &&
          engine.currentTask() === task &&
          admission.current();
        if (
          !bind ||
          !occurrence ||
          task === undefined ||
          !admission.current() ||
          !args ||
          typeof args !== "object" ||
          Array.isArray(args) ||
          Reflect.ownKeys(args).length
        )
          throw Error("Public read unavailable");
        const original = await engine.proof(abortSignal);
        if (!original || original.occurrence !== occurrence || original.workId !== admission.workId)
          throw Error("Public read unavailable");
        const verify = async () => {
          if (!current()) return false;
          const p = await engine.proof(abortSignal);
          return (
            !!p &&
            p.occurrence === occurrence &&
            p.workId === admission.workId &&
            p.instance === original.instance &&
            p.conversation === original.conversation &&
            (await admission.matches(p.instance, p.conversation)) &&
            current()
          );
        };
        issued.set(work, { current, verify, signal: abortSignal });
        try {
          if (!(await verify())) throw Error("Public read unavailable");
          const bound = bind(work);
          if (!bound) throw Error("Public read unavailable");
          const ids = await bound.publicActions().topStoryIds();
          if (!(await verify())) throw Error("Public read unavailable");
          return { output: [{ type: "text", text: JSON.stringify(ids) }], details: undefined };
        } finally {
          issued.delete(work);
        }
      },
    });
  }
  return { tool, connect };
}
