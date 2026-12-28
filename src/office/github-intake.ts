import { confirmedReply } from "./confirmed-reply.js";
import { buildGithubConversationId } from "./index.js";
import { openIntakeChat } from "./chat-file.js";
import type { ChatTarget, GithubReceipt, OfficeAddress, Workspace } from "./types.js";

type Binding = (
  office: OfficeAddress,
  installation: string,
  kind: "shared",
  login: string,
) => (() => boolean) | undefined;
function githubLine(date: string, ts: string, user: string, text: string) {
  return JSON.stringify({
    date,
    ts,
    user,
    userName: user,
    text,
    attachments: [],
    isMessagingBot: false,
  });
}
function confirmedReplyPost(target: ChatTarget, receipt: GithubReceipt, current: () => boolean) {
  const { owner, repo, number } = receipt.ref;
  const expected = "/repos/" + owner.toLowerCase() + "/" + repo.toLowerCase() + "/issues/" + number;
  function check() {
    if (!current() || !receipt.active()) throw new Error("Inactive GitHub reply");
  }
  return async (commentBody: string) => {
    check();
    const sent = await receipt.send(commentBody);
    check();
    const url = URL.parse(sent.issue_url);
    if (
      !Number.isSafeInteger(sent.id) ||
      sent.id <= 0 ||
      url?.origin !== "https://api.github.com" ||
      url.pathname.toLowerCase() !== expected
    )
      throw new Error("GitHub did not confirm this issue comment");
    const id = String(sent.id);
    return confirmedReply({
      ...target,
      id,
      check,
      user: receipt.installation,
      displayName: receipt.login,
      replyTo: receipt.ts,
      sessionKey: target.address.conversationId,
    });
  };
}
export function githubIntake(workspace: Workspace, bind: Binding) {
  return <H extends object>(lookup: (actual: H) => GithubReceipt | undefined) => {
    const spent = new WeakSet<H>();
    return async (actual: H) => {
      const receipt = lookup(actual);
      if (!receipt || spent.has(actual)) return false;
      spent.add(actual);
      const { ref, installation, ts, date, user, text } = receipt;
      const address = {
        platform: "github",
        conversationId: buildGithubConversationId(ref),
      } as const;
      const current = bind(address, installation, "shared", receipt.login);
      if (!current) return false;
      if (receipt.skipLog) return receipt.active();
      const { file, target } = openIntakeChat(workspace, address);
      const live = () => current() && lookup(actual) === receipt;
      try {
        if (!live()) return false;
        let header: string | undefined;
        if (receipt.firstContact && !file.read().trim()) {
          const issue = await receipt.fetchBody().catch(() => undefined);
          if (!live()) return false;
          const path =
            issue?.repository_url && URL.parse(issue.repository_url)?.pathname.toLowerCase();
          if (
            issue &&
            issue.number === ref.number &&
            path === `/repos/${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}` &&
            !file.read().trim()
          ) {
            const time = Date.parse(date);
            header = githubLine(
              new Date((Number.isFinite(time) ? time : Date.now()) - 1000).toISOString(),
              "issue",
              issue.user.login,
              `# ${issue.title}\n\n${issue.body ?? ""}`.trim(),
            );
          }
        }
        const lines = header ? [header] : [];
        if (!receipt.bodyEvent) lines.push(githubLine(date, ts, user, text));
        if (lines.length) file.append(lines.join("\n") + "\n");
        return confirmedReplyPost(target, receipt, current);
      } finally {
        file.close();
      }
    };
  };
}
