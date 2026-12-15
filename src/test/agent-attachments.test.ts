import { expect, test } from "vitest";
import { buildPromptPayload } from "../harness/prompt.js";
import type { ConversationMessage } from "../runtime/types.js";

test("the prompt lists the host-selected workspace file, never a host path or a name lookup", async () => {
  const paths = [
    "attachments/report.pdf",
    "attachment-receipt-a-0-report.pdf",
    "attachment-receipt-b-0-report.pdf",
    "attachment-receipt-c-0-image.png",
  ];
  const message: ConversationMessage = {
    id: "one",
    address: { platform: "slack", conversationId: "D1" },
    sessionKey: "D1",
    conversationKind: "direct",
    userId: "owner",
    text: "inspect these",
    attachments: paths.map((workspaceFile) => ({ name: "display only", workspaceFile })),
  };
  const payload = await buildPromptPayload(message);
  expect(payload.userMessage).toContain(`<attachments>\n${paths.join("\n")}\n</attachments>`);
  expect(payload.imageAttachments).toEqual([]);
});
