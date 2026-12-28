import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { GITHUB_ISSUE_BODY_TS, githubReviewCommentTs } from "./ids.js";
import type { GithubActivity, GithubWebhookDelivery } from "./types.js";

const Account = Type.Object({ login: Type.String() });
const User = Type.Object({ login: Type.String(), type: Type.String() });

const Repository = Type.Object({
  name: Type.String(),
  private: Type.Boolean(),
  owner: Account,
});

const IssueLike = Type.Object({
  number: Type.Number(),
  title: Type.String(),
  body: Type.Union([Type.String(), Type.Null()]),
  user: User,
  created_at: Type.String(),
});

const Base = { repository: Repository, sender: User, action: Type.String() };
const assignee = Type.Optional(Type.Union([Account, Type.Null()]));
const IssuesPayload = Type.Object({ ...Base, issue: IssueLike, assignee });
const PullRequestPayload = Type.Object({
  ...Base,
  pull_request: IssueLike,
  assignee,
  requested_reviewer: Type.Optional(Account),
});

const Comment = { id: Type.Number(), body: Type.String(), user: User, created_at: Type.String() };
const IssueCommentPayload = Type.Object({
  ...Base,
  issue: IssueLike,
  comment: Type.Object(Comment),
});
const ReviewCommentPayload = Type.Object({
  ...Base,
  pull_request: IssueLike,
  comment: Type.Object({
    ...Comment,
    path: Type.String(),
    line: Type.Union([Type.Number(), Type.Null()]),
    diff_hunk: Type.String(),
    in_reply_to_id: Type.Optional(Type.Number()),
  }),
});

type IssueLikeValue = Static<typeof IssueLike>;

function activityBase(
  payload: { repository: Static<typeof Repository>; sender: Static<typeof User> },
  issue: IssueLikeValue,
) {
  return {
    repo: {
      owner: payload.repository.owner.login.toLowerCase(),
      repo: payload.repository.name.toLowerCase(),
      private: payload.repository.private,
    },
    number: issue.number,
    sender: { login: payload.sender.login, isBot: payload.sender.type === "Bot" },
  };
}

function fromIssueOrPr(
  payload: Static<typeof IssuesPayload> | Static<typeof PullRequestPayload>,
  issue: IssueLikeValue,
  now: string,
): GithubActivity | null {
  const base = {
    ...activityBase(payload, issue),
    ts: GITHUB_ISSUE_BODY_TS,
    text: `# ${issue.title}\n\n${issue.body ?? ""}`.trim(),
  };
  const kind = payload.action;
  switch (kind) {
    case "opened":
      return { ...base, kind, target: null, createdAt: issue.created_at };
    case "assigned":
      return payload.assignee
        ? { ...base, kind, target: payload.assignee.login, createdAt: now }
        : null;
    case "review_requested":
      return "requested_reviewer" in payload && payload.requested_reviewer
        ? { ...base, kind, target: payload.requested_reviewer.login, createdAt: now }
        : null;
    default:
      return null;
  }
}

export function readGithubActivity(
  delivery: GithubWebhookDelivery,
  now = new Date().toISOString(),
): GithubActivity | null {
  const { payload } = delivery;
  switch (delivery.event) {
    case "issues": {
      return Value.Check(IssuesPayload, payload)
        ? fromIssueOrPr(payload, payload.issue, now)
        : null;
    }
    case "pull_request": {
      return Value.Check(PullRequestPayload, payload)
        ? fromIssueOrPr(payload, payload.pull_request, now)
        : null;
    }
    case "issue_comment": {
      if (!Value.Check(IssueCommentPayload, payload) || payload.action !== "created") return null;
      const { comment, sender } = payload;
      const { user } = comment;
      return {
        ...activityBase(payload, payload.issue),
        kind: "comment",
        sender: {
          login: user.login,
          isBot: user.type === "Bot",
          nativeHumanInput:
            sender.type === "User" &&
            user.type === "User" &&
            sender.login.toLowerCase() === user.login.toLowerCase()
              ? true
              : undefined,
        },
        target: null,
        ts: String(comment.id),
        text: comment.body,
        createdAt: comment.created_at,
      };
    }
    case "pull_request_review_comment": {
      if (!Value.Check(ReviewCommentPayload, payload) || payload.action !== "created") return null;
      const { comment } = payload;
      return {
        ...activityBase(payload, payload.pull_request),
        kind: "review_comment",
        sender: { login: comment.user.login, isBot: comment.user.type === "Bot" },
        target: null,
        ts: githubReviewCommentTs(comment.id),
        text: comment.body,
        createdAt: comment.created_at,
        review: {
          commentId: comment.id,
          path: comment.path,
          line: comment.line,
          diffHunk: comment.diff_hunk,
          inReplyToId: comment.in_reply_to_id,
        },
      };
    }
    default:
      return null;
  }
}
