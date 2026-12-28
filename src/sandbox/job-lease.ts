import { isInstanceId } from "./oci.js";
export class UnavailableJobHandle extends Error {
  constructor() {
    super("Unknown job handle");
  }
}
type Outcome = Readonly<{ status: "exited"; exitCode: number } | { status: "unknown" }>;
interface Options {
  engine(args: readonly string[]): Promise<{ stdout: string }>;
  createFromProjection(command: string): Promise<{ stdout: string }>;
  work: object;
  currentWork(): Promise<object | undefined>;
  verifyStop?(caller: object): Promise<(() => boolean) | undefined>;
  register(command: string): { complete(outcome: Outcome): Promise<void> | boolean } | undefined;
}
function exitOutcome(output: string): Outcome {
  const text = output.trim();
  return /^(0|[1-9]\d{0,2})$/.test(text) && Number(text) <= 255
    ? { status: "exited", exitCode: Number(text) }
    : { status: "unknown" };
}
async function drain(tasks: Promise<unknown>[]) {
  const outcomes = await Promise.allSettled(tasks);
  for (const result of outcomes) if (result.status === "rejected") throw result.reason;
}
async function createJob(create: Options["createFromProjection"], command: string) {
  const id = (await create(command)).stdout.trim();
  if (!isInstanceId(id)) throw new Error("Engine did not confirm a job container ID");
  return id;
}
export function jobLease({
  engine,
  createFromProjection,
  work,
  currentWork,
  register,
  verifyStop,
}: Options) {
  const running = new Set<() => Promise<void>>();
  let closed = false;
  const authorized = async () => !closed && (await currentWork()) === work && !closed;
  async function startJob(command: string) {
    if (
      arguments.length !== 1 ||
      typeof command !== "string" ||
      !command.trim() ||
      !(await authorized()) ||
      closed
    )
      throw new Error("No job launch admission");
    const record = register(command);
    if (!record) throw new Error("Job registration refused");
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let id: string | undefined;
    let settled = false;
    let mutation: Promise<void> = Promise.resolve();
    let removal: Promise<void> | undefined;
    const remove = async () => {
      await mutation.catch(() => undefined);
      if (id) await engine(["rm", "-f", id]);
      running.delete(retire);
    };
    const report = async (outcome: Outcome) => {
      await record.complete(outcome);
    };
    const settle = async (outcome: Outcome) => {
      removal ??= remove().catch((error: unknown) => {
        removal = undefined;
        throw error;
      });
      if (settled) return removal;
      settled = true;
      finish();
      await drain([removal, report(outcome)]);
    };
    const retire = () => settle({ status: "unknown" });
    running.add(retire);
    try {
      if (closed) throw new Error("Job lease retired during registration");
      mutation = Promise.resolve().then(async () => {
        if (!settled) id = await createJob(createFromProjection, command);
      });
      await mutation;
      if (!id || settled) throw new Error("Job lease retired during launch");
      if (!(await authorized()) || settled) throw new Error("Job lease is no longer current");
      const instance = id;
      mutation = Promise.resolve().then(async () => {
        if (!settled) await engine(["start", instance]);
      });
      await mutation;
      if (settled) throw new Error("Job lease retired during start");
      void engine(["wait", instance])
        .then((r) => settle(exitOutcome(r.stdout)), retire)
        .catch(() => undefined);
      return Object.freeze({
        finished,
        async signal(action: "stop", caller?: object) {
          if (action !== "stop" || settled || closed || arguments.length > 2)
            throw new UnavailableJobHandle();
          let allowed;
          try {
            allowed =
              arguments.length === 1
                ? await authorized()
                : caller && (await verifyStop?.(caller))?.();
          } catch {
            throw new UnavailableJobHandle();
          }
          if (!allowed || settled || closed) throw new UnavailableJobHandle();
          await engine(["kill", instance]);
        },
      });
    } catch (error) {
      await retire();
      throw error;
    }
  }
  return Object.freeze({
    lease: Object.freeze({ startJob }),
    async close() {
      closed = true;
      await drain([...running].map((retire) => retire()));
    },
  });
}
