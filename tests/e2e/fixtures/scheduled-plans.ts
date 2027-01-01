import type { Page } from "@playwright/test";
import { createAcpCapabilities } from "../../../packages/protocol/src/acp-capabilities.js";
import type {
  AcpPlanView,
  AcpPlanRunSummary,
  SaveAcpPlan,
  RunAcpPlan,
} from "../../../packages/protocol/src/acp-plan-api.js";
import { mockAcpWorkspace } from "./acp-defaults.js";

// 只模拟 Daemon 实际提供的双修订接口，视图和资源均由真实共享 SDK 解码。
export async function mockScheduledPlans(page: Page, initial?: AcpPlanView) {
  await mockAcpWorkspace(page);
  await page.route("**/v1/capabilities", (route) =>
    route.fulfill({ json: createAcpCapabilities("codex") }),
  );
  await page.routeWebSocket("**/v1/acp/plans/events", (socket) => {
    socket.send(JSON.stringify({ type: "acp-plans.changed" }));
  });
  const state = {
    view: initial,
    history: [] as AcpPlanRunSummary[],
    saves: [] as SaveAcpPlan[],
    runs: [] as RunAcpPlan[],
    deletes: [] as number[],
    listReads: 0,
  };
  await page.route("**/v1/acp/plans?*", (route) => {
    state.listReads += 1;
    const view = state.view;
    const { projectId, engine, name, schedule, enabled } = view?.definition ?? {};
    return route.fulfill({
      json: {
        nextCursor: null,
        data: view
          ? [
              {
                source: view.source,
                scheduleId: view.scheduleId,
                revision: view.revision,
                name,
                projectId,
                engine,
                schedule,
                enabled,
                stateRevision: view.state?.revision ?? null,
                scheduledRevision: view.state?.definitionRevision ?? null,
                nextRunAt: view.state?.nextRunAt ?? null,
              },
            ]
          : [],
      },
    });
  });
  await page.route(/\/v1\/acp\/plans\/[^/]+\/history$/u, (route) =>
    route.fulfill({ json: { projectId: "codexly", data: state.history } }),
  );
  await page.route(/\/v1\/acp\/plans\/[^/]+\/run$/u, (route) => {
    const input = route.request().postDataJSON() as RunAcpPlan;
    state.runs.push(input);
    return route.fulfill({ json: { runId: input.runId } });
  });
  await page.route(/\/v1\/acp\/plans\/[^/]+$/u, (route) => {
    const request = route.request();
    if (request.method() === "DELETE") {
      state.deletes.push((request.postDataJSON() as { expectedRevision: number }).expectedRevision);
      state.view = undefined;
      return route.fulfill({ json: { deleted: true } });
    }
    if (request.method() === "PUT") {
      const input = request.postDataJSON() as SaveAcpPlan;
      state.saves.push(input);
      const revision = (state.view?.revision ?? 0) + 1;
      state.view = {
        source: "web",
        scheduleId: new URL(request.url()).pathname.split("/").at(-1) ?? "",
        revision,
        definition: input.definition,
        state: {
          revision: (state.view?.state?.revision ?? 0) + 1,
          definitionRevision: revision,
          nextRunAt: null,
        },
        canEdit: true,
        resources: [],
      };
    }
    return state.view ? route.fulfill({ json: state.view }) : route.fulfill({ status: 404 });
  });
  return state;
}

export function savedPlan(name: string): AcpPlanView {
  return {
    source: "web",
    scheduleId: "existing",
    revision: 3,
    canEdit: true,
    resources: [],
    state: { revision: 7, definitionRevision: 3, nextRunAt: null },
    definition: {
      name,
      projectId: "codexly",
      engine: "codex",
      values: {},
      enabled: true,
      schedule: { type: "once", atUnixMs: Date.now() + 3_600_000 },
      prompt: { type: "prompt", text: "检查项目", attachments: [], skills: [] },
    },
  };
}
