import { LiveDoc, type ConversationId, type TaskId, type Tx } from "@earendil-works/pi-durable";

export const CHILD_TOOLS = Object.freeze(["read", "bash", "edit", "write"]);

export function subagentRequestId(task: TaskId) {
  return `subagent:${task}`;
}

type TaskRecord = Awaited<ReturnType<Tx["task"]>>;

interface LiveConversationTaskOptions {
  rootOnly?: boolean;
  expectedId?: TaskId;
}

export function isLiveConversationTask(
  task: TaskRecord,
  conversation: ConversationId,
  options?: LiveConversationTaskOptions,
): task is NonNullable<TaskRecord> {
  return Boolean(
    task &&
    (options?.expectedId === undefined || task.id === options.expectedId) &&
    task.conversationId === conversation &&
    (!options?.rootOnly || !task.owner) &&
    !task.background &&
    !task.abortRequested &&
    task.state.status !== "terminal" &&
    task.state.status !== "completing",
  );
}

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
  if (!isLiveConversationTask(task, conversation, { rootOnly: true, expectedId: run.taskId }))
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
    if (!isLiveConversationTask(record, conversation, { expectedId: id })) return false;
    if (record.owner === generation) return true;
    id = record.owner;
  }
  return false;
}
