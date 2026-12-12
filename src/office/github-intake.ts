import { buildGithubConversationId } from "./index.js";
import { pinOfficeChat } from "./chat-file.js";
import type { GithubConversationRef, OfficeAddress, Workspace } from "./types.js";

interface GithubReceipt {
  login: string;
  installation: string;
  ref: GithubConversationRef;
  ts: string;
  text: string;
  user: string;
  date: string;
  bodyEvent: boolean;
  firstContact: boolean;
  skipLog: boolean;
  active(): boolean;
  send(text: string): Promise<{ id: number; issue_url: string }>;
  fetchBody(): Promise<{
    number: number;
    repository_url?: string;
    title: string;
    body: string | null;
    user: { login: string };
  }>;
}
type Binding = (
  office: OfficeAddress,
  installation: string,
  kind: "shared",
  login: string,
) => (() => boolean) | undefined;
function confirmedReplyPost(
  workspace: Workspace,
  address: OfficeAddress,
  receipt: GithubReceipt,
  current: () => boolean,
  identity: string,
) {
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
    return Object.freeze({
      id,
      append: function (text: string) {
        check();
        if (arguments.length !== 1 || typeof text !== "string")
          throw new Error("Expected reply text");
        const file = pinOfficeChat(workspace.root, address);
        try {
          if (file.identity !== identity) throw new Error("Office chat changed");
          file.append(
            JSON.stringify({
              date: new Date().toISOString(),
              ts: id,
              user: receipt.installation,
              displayName: receipt.login,
              text,
              isMessagingBot: true,
              replyTo: receipt.ts,
              sessionKey: address.conversationId,
            }) + "\n",
          );
        } finally {
          file.close();
        }
      },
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
      const office = workspace.office(address);
      office.ensure();
      const file = pinOfficeChat(workspace.root, address);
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
            header = JSON.stringify({
              date: new Date(
                (Number.isFinite(Date.parse(date)) ? Date.parse(date) : Date.now()) - 1_000,
              ).toISOString(),
              ts: "issue",
              user: issue.user.login,
              userName: issue.user.login,
              text: `# ${issue.title}\n\n${issue.body ?? ""}`.trim(),
              attachments: [],
              isMessagingBot: false,
            });
          }
        }
        const comment = receipt.bodyEvent
          ? undefined
          : JSON.stringify({
              date,
              ts,
              user,
              userName: user,
              text,
              attachments: [],
              isMessagingBot: false,
            });
        const lines = [header, comment].filter((value) => value !== undefined);
        if (lines.length) file.append(lines.join("\n") + "\n");
        return confirmedReplyPost(workspace, address, receipt, current, file.identity);
      } finally {
        file.close();
      }
    };
  };
}
