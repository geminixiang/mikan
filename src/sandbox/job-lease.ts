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
      !(await authorized())
    )
      throw new Error("No job launch admission");
    const record = register(command);
    if (!record) throw new Error("Job registration refused");
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let id: string | undefined,
      settled = false;
    const settle = async (outcome: Outcome) => {
      if (settled) return;
      settled = true;
      finish();
      running.delete(retire);
      try {
        await record.complete(outcome);
      } finally {
        if (id) await engine(["rm", "-f", id]);
      }
    };
    const retire = () => settle({ status: "unknown" });
    running.add(retire);
    try {
      const created = (await createFromProjection(command)).stdout.trim();
      if (!/^[0-9a-f]{64}$/.test(created))
        throw new Error("Engine did not confirm a job container ID");
      id = created;
      if (settled) {
        await engine(["rm", "-f", id]);
        throw new Error("Job lease retired during launch");
      }
      if (!(await authorized()) || settled) throw new Error("Job lease is no longer current");
      await engine(["start", id]);
      if (settled) throw new Error("Job lease retired during start");
      const instance = id;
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
      await Promise.all([...running].map((retire) => retire()));
    },
  });
}
