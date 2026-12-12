import { issueTestLink } from "./fixtures/host-links.js";
import { SessionStore } from "../sessions/session-store.js";
import { bindInspectSession } from "../runtime/session-inspection.js";
import { InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import { InMemorySessionViewTokenStore } from "../adapters/web/session-view/portal.js";

export function runtimeServices(_stateDir: string) {
  return {
    sessionViewTokenStore: new InMemorySessionViewTokenStore(issueTestLink, (verify) =>
      bindInspectSession(SessionStore.connectVerifiedViewers(verify)),
    ),
    adminTokenStore: new InMemoryAdminTokenStore(issueTestLink),
  };
}
