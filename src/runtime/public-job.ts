import { randomUUID } from "node:crypto";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ReceiptRun, NoticeRoute, NoticeRegistration, Deliver } from "./types.js";
import type { PersonalInvocation } from "./types.js";
import type { OpenJobs } from "./live-receipts.js";
interface Admission extends NoticeRoute {
  requestId: string;
  current(): boolean;
  withOffice<T>(
    use: (scope: Pick<ReceiptRun, "workspaceProjection" | "sessionStorage">) => Promise<T>,
  ): Promise<T>;
}
interface Ports {
  engine: PersonalInvocation;
  open: OpenJobs;
  read(
    storage: ReturnType<ReceiptRun["sessionStorage"]>,
    key: string,
  ): Promise<{ instance: string; conversation: number } | undefined>;
  register(id: string, facts: NoticeRegistration, command: string): boolean;
  finish(id: string, text: string): boolean;
  delivery(facts: NoticeRegistration): Deliver;
}
export function publicOfficeJobs(ports: Ports) {
  return (admitted: Admission): ToolRegistration =>
    ports.engine.wrap({
      name: "start_job",
      description: "Start a detached credentialless job. Its completion is delivered here.",
      parameters: {
        type: "object",
        properties: { command: { type: "string", minLength: 1 } },
        required: ["command"],
        additionalProperties: false,
      },
      execute: async (args) => {
        if (
          !admitted.current() ||
          !args ||
          typeof args !== "object" ||
          Reflect.ownKeys(args).length !== 1 ||
          !("command" in args) ||
          typeof args.command !== "string" ||
          !args.command.trim()
        )
          throw new Error("Invalid public job launch");
        const command = args.command,
          task = ports.engine.currentTask(),
          occurrence = ports.engine.currentOccurrence();
        if (task === undefined || !occurrence) throw new Error("Missing public job invocation");
        await admitted.withOffice(async (scope) => {
          const currentWork = async () => {
            const p = await ports.engine.proof();
            if (
              !p ||
              !admitted.current() ||
              p.occurrence !== occurrence ||
              p.workId !== admitted.requestId ||
              ports.engine.currentTask() !== task
            )
              return undefined;
            const actual = await ports.read(scope.sessionStorage(), admitted.sessionKey);
            return actual?.instance === p.instance &&
              actual.conversation === p.conversation &&
              admitted.current()
              ? admitted
              : undefined;
          };
          const id = JSON.stringify([
            "public-job",
            admitted.address.platform,
            admitted.address.conversationId,
            admitted.requestId,
            task,
          ]);
          const ref = randomUUID();
          const facts = {
            address: admitted.address,
            thread: admitted.thread,
            sessionKey: admitted.sessionKey,
            kind: "job-completed" as const,
            occurrence: `job:${ref}`,
            fireId: ref,
          };
          const jobs = ports.open(scope.workspaceProjection(), {
            work: admitted,
            currentWork,
            register: () => {
              if (!ports.register(id, facts, command)) return undefined;
              const deliver = ports.delivery(facts);
              return {
                complete(outcome) {
                  const text = `Job ${command}: ${outcome.status === "unknown" ? "Interrupted; outcome unknown" : `exit ${outcome.exitCode}`}`;
                  if (!ports.finish(id, text)) return false;
                  void deliver({ kind: "job-completed", text }).catch(() => undefined);
                  return true;
                },
              };
            },
          });
          await jobs.lease.startJob(command);
        });
        return { output: [{ type: "text", text: "Job started" }], details: undefined };
      },
    });
}
