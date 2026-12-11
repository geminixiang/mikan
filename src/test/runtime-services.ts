import { InMemoryAdminTokenStore } from "../adapters/web/admin/portal.js";
import { InMemorySessionViewTokenStore } from "../adapters/web/session-view/portal.js";

export function runtimeServices(_stateDir: string) {
  return {
    sessionViewTokenStore: new InMemorySessionViewTokenStore(),
    adminTokenStore: new InMemoryAdminTokenStore(),
  };
}
