import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ChannelTurn, PersonalInvocation, TeamWork } from "./types.js";

type Offer = (turn: ChannelTurn) => ToolRegistration | readonly ToolRegistration[] | undefined;

export function liveTeamTools(...offers: Offer[]) {
  return (turn: ChannelTurn) => offers.flatMap<ToolRegistration>((offer) => offer(turn) ?? []);
}

interface GuardedTeamCall {
  engine: PersonalInvocation;
  work: TeamWork;
  signal: AbortSignal;
  permitted(): boolean;
  verify(): Promise<boolean>;
  call(current: () => boolean): Promise<string>;
}
export async function guardedTeamCall({
  engine,
  work,
  signal,
  permitted,
  verify,
  call,
}: GuardedTeamCall) {
  const occurrence = engine.currentOccurrence(),
    task = engine.currentTask();
  const current = () =>
    work.current() &&
    !signal.aborted &&
    !!occurrence &&
    task !== undefined &&
    engine.currentOccurrence() === occurrence &&
    engine.currentTask() === task &&
    permitted();
  if (!current()) throw Error();
  const proof = await engine.proof(signal);
  if (!proof || proof.workId !== work.requestId || proof.occurrence !== occurrence) throw Error();
  const session = await work.session();
  if (
    !session ||
    session.instance !== proof.instance ||
    session.conversation !== proof.conversation ||
    !current() ||
    !(await verify()) ||
    !current()
  )
    throw Error();
  const text = await call(current);
  if (!current() || !(await verify()) || !current()) throw Error();
  return text;
}
