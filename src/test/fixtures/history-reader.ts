import { onTestFinished } from "vitest";
import { bindChat } from "../../office/bound-chat.js";
import { pinOfficeChat } from "../../office/chat-file.js";
import type { Office } from "../../office/types.js";
export function historyReader(office: Office) {
  office.ensure();
  const file = pinOfficeChat(office.workspace.root, office.address);
  onTestFinished(() => file.close());
  return bindChat(file, () => ({}));
}
