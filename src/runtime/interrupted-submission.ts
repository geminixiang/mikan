import { LiveDoc, type ConversationId, type TaskId, type Tx } from "@earendil-works/pi-durable";

export async function interruptedSubmissionTask(
  tx: Tx,
  conversation: ConversationId,
  workId: string,
) {
  const submission = await tx.submissionByRequest(conversation, workId);
  if (
    submission?.type !== "input" ||
    submission.status !== "placed" ||
    submission.requestId !== workId ||
    submission.conversationId !== conversation
  )
    return undefined;
  const { run } = await tx.doc(LiveDoc, conversation);
  if (!run || run.inputs.length !== 1 || run.inputs[0] !== submission.id) return undefined;
  const task = await tx.task(run.taskId);
  if (
    !task ||
    task.id !== run.taskId ||
    task.conversationId !== conversation ||
    task.owner ||
    task.background ||
    task.abortRequested ||
    task.state.status === "terminal" ||
    task.state.status === "completing"
  )
    return undefined;
  return task.id;
}

export async function ownsInvocationTask(
  tx: Tx,
  conversation: ConversationId,
  workId: string,
  invoked: TaskId,
) {
  const generation = await interruptedSubmissionTask(tx, conversation, workId);
  if (generation === undefined || invoked === generation) return false;
  const visited = new Set<TaskId>();
  let id: TaskId | undefined = invoked;
  while (id !== undefined && !visited.has(id)) {
    visited.add(id);
    const record = await tx.task(id);
    if (
      !record ||
      record.id !== id ||
      record.conversationId !== conversation ||
      record.background ||
      record.abortRequested ||
      record.state.status === "terminal" ||
      record.state.status === "completing"
    )
      return false;
    if (record.owner === generation) return true;
    id = record.owner;
  }
  return false;
}
