import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type MutableModels,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import { MikanModels } from "../../harness/models.js";
import { MikanAgentSession } from "../../harness/session.js";
import { createAttachTool } from "../../harness/tools/attach.js";
import { createOfficeAddress } from "../../office/index.js";
import { SessionStore } from "../../sessions/session-store.js";
import { createWorkspace } from "../workspace-fixture.js";

/** Run the named uploads as separate Pi tasks under the admitted request. */
export async function piFileCalls(
  dir: string,
  requestId: string,
  steps: Record<string, (task: number) => Promise<void>>,
) {
  const models = MikanModels.create({ modelsJsonPath: join(dir, "models.json") });
  const faux = fauxProvider();
  (models.models as MutableModels).setProvider(faux.provider);
  const office = createWorkspace({
    root: join(dir, "workspace"),
    stateDir: join(dir, "state"),
  }).office(createOfficeAddress("slack", "D1"));
  const store = await SessionStore.open(office, "D1:1");
  try {
    const { tool, setUploadFunction } = createAttachTool();
    const tasks = new Map<string, number>();
    const failures: unknown[] = [];
    setUploadFunction(async (path, _title, task) => {
      tasks.set(path, task);
      try {
        await steps[path]!(task);
      } catch (error) {
        failures.push(error);
        throw error;
      }
    });
    faux.setResponses([
      ...Object.keys(steps).map((path) =>
        fauxAssistantMessage(fauxToolCall("attach", { path, label: "share" }), {
          stopReason: "toolUse",
        }),
      ),
      fauxAssistantMessage("done"),
    ]);
    await new MikanAgentSession({
      model: faux.getModel() as Model<Api>,
      models,
      sessionStore: store,
      tools: [tool],
      thinkingLevel: "off",
      systemPrompt: "prompt",
    }).prompt("share files", { requestId });
    if (failures.length) throw failures[0];
    if (tasks.size !== Object.keys(steps).length) throw Error("Missing Pi file call");
    return tasks;
  } finally {
    await store.close();
  }
}
