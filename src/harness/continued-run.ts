const CONTINUED_RUN_ID_PREFIX = "continue:";

export function continuedRunId(sessionKey: string): string {
  return `${CONTINUED_RUN_ID_PREFIX}${sessionKey}`;
}
