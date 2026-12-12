import { fields, match, page, plan, record, refused, text } from "./read-contract.js";
const id = (v: unknown) => match(v, /^[1-9][0-9]{0,18}$/);
const date = (v: unknown) =>
  match(v, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/);
// Issue event output has no independently usable project id. The host must
// resolve this issue in the admitted org/project under the same grant first.
export function sentryReads(org: string, projectId: string, issueId: string) {
  match(org, /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/);
  id(projectId);
  if (!Number.isSafeInteger(Number(projectId))) return refused();
  id(issueId);
  const target = { organizationIdOrSlug: org, issueId };
  function summary(v: Record<string, unknown>) {
    if (record(v.project).id !== projectId) return refused();
    return {
      id: id(v.id),
      title: text(v.title),
      count: match(v.count, /^(0|[1-9][0-9]{0,18})$/),
      status: match(v.status, /^(resolved|unresolved|ignored)$/),
      lastSeen: date(v.lastSeen),
    };
  }
  function event(v: Record<string, unknown>) {
    if (v.issueId !== issueId) return refused();
    return {
      id: match(v.eventId, /^[0-9a-f]{32}$/),
      summary: text(v.title),
      date: date(v.dateCreated),
    };
  }
  return {
    issues(meta: unknown, input: unknown) {
      fields(input);
      return plan(
        "sentry.list_organization_issues",
        meta,
        { organizationIdOrSlug: org, projectIds: Object.freeze([Number(projectId)]), limit: 50 },
        (r) => ({ issues: page(r.issues, summary) }),
      );
    },
    issue(meta: unknown, input: unknown) {
      fields(input);
      return plan("sentry.get_issue", meta, target, (r) => {
        const v = record(r.issue);
        return v.id === issueId ? summary(v) : refused();
      });
    },
    events(meta: unknown, input: unknown) {
      fields(input);
      return plan("sentry.list_issue_events", meta, { ...target, full: false }, (r) => ({
        events: page(r.events, event),
      }));
    },
    event(meta: unknown, input: unknown) {
      const eventId = match(fields(input, "eventId").eventId, /^[0-9a-f]{32}$/);
      return plan("sentry.get_issue_event", meta, { ...target, eventId }, (r) => {
        const v = record(r.event);
        return v.eventId === eventId ? event(v) : refused();
      });
    },
  };
}
