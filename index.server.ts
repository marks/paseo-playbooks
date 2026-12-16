import { workspaceExecutions } from "./server/workspace-executions";
import { homedir } from "node:os";
import { overviewSettings } from "./shared/overview-settings";
import { indexBadges } from "./shared/workspace-badges";
import path from "node:path";
import { needsReview } from "./shared/gates";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/** The daemon API handed to plugin handlers (typed via the SDK, so the build needs no @getpaseo/client). */
type PaseoApi = PluginHandlerContext["paseo"];
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PluginRpcContract } from "@getpaseo/plugin";
import type { ZodType, input as ZodInput, output as ZodOutput } from "zod";
import {
  archiveRunRpc,
  dismissLaunchRpc,
  cancelRunRpc,
  createExampleRpc,
  pauseRunRpc,
  resumeRunRpc,
  overrideQuotaRpc,
  decideGateRpc,
  deferGateRpc,
  returnGateRpc,
  headerStateRpc,
  needsYouRpc,
  overviewStateRpc,
  overviewBadgesRpc,
  analyticsStateRpc,
  quotaLimitationRpc,
  listPlaybooks,
  listProjectProfilesRpc,
  setProfileRpc,
  listRuns,
  stepDetailRpc,
  listWorkspaceAgents,
  markRunSeenRpc,
  scriptOutputRpc,
  admissionStatusRpc,
  nudgeStepRpc,
  addFanoutItemRpc,
  createProjectPlaybooksManagerFilesRpc,
  listProjectPlaybooksManagersRpc,
  listProjectManagersRpc,
  openProjectManagerRpc,
  workspaceExecutionsRpc,
  openProjectPlaybooksManagerRpc,
  restartProjectPlaybooksManagerRpc,
  saveProjectPlaybooksManagerAttachmentRpc,
  readRichImageRpc,
  restartRunRpc,
  setRunPriorityRpc,
  resetBurnRateRpc,
  setLimitSwitchRpc,
  setRunQuotaExemptRpc,
  recoverManagerRpc,
  retryStepRpc,
  startAfterTaskRpc,
  startRun,
} from "./shared/contracts";
import { summarizeRun } from "./shared/types";
import { HostBridge } from "./server/host-bridge";
import { leanRun, stepDetail } from "./shared/lean";
import { readEventCoreConfig, setProjectProfile } from "./server/config";
import { hasPlaybooks, loadPlaybooksForDisplay, projectProfilesForDisplay } from "./server/loader";
import { invalidateDisplayCache } from "./server/display-cache";
import { GATE_LABEL, Runtime, STEP_LABEL, UserError } from "./server/runtime";
import { saveAttachment } from "./server/attachments";
import { readRichImage, richImageRoots } from "./server/rich-image";
import { PROJECT_PLAYBOOKS_MANAGER_LABEL } from "./server/project_manager";
import { createProjectPlaybooksManagerStarter, createStarter } from "./server/starter";
import { migrateDataDir } from "./server/data-dir";
import { defaultRunsDir, RunStore } from "./server/store";
import { deferGateTool, returnGateTool, gateTool, getProjectPlaybooksManagerTool, managerTools, resumeGateTool, runTools, projectManagerStartTools, projectManagerTool, stepTools, validateTool } from "./server/tools";

let safetyNet = false;
/** One bad call (a refused result, a failed timer) must not take every run's tools down: log it and keep serving. */
function installSafetyNet(): void {
  if (safetyNet) return;
  safetyNet = true;
  process.on("unhandledRejection", (reason) => console.error("[playbooks] unhandled rejection (kept serving):", reason));
  process.on("uncaughtException", (error) => console.error("[playbooks] uncaught exception (kept serving):", error));
}

export default function contribute(server: PluginServerContext) {
  installSafetyNet();
  migrateDataDir();
  // The Playbooks screen's preferences (the order of the playbooks), kept by the host.
  server.registerSettings(overviewSettings);
  // `event_core` of config.yaml is read once, at start: change it, then reload the plugin.
  const store = new RunStore(defaultRunsDir());
  const ready = readEventCoreConfig().then((eventCore) => {
    store.configure(eventCore);
    return store.init();
  });
  const runtime = new Runtime(store);
  const bridge = new HostBridge({
    snapshot: () => overviewState(),
    invoke: async (method, input, paseo) => {
      const entry = localHandlers.get(method);
      if (!entry) throw new UserError(`unknown action: ${method}`);
      await enter(paseo);
      const parsed = await entry.contract.input.parseAsync(input);
      return entry.handler(parsed, { paseo });
    },
  });
  store.onChange(() => bridge.requestPublish());

  /** Every entry point waits for the store, hands the runtime the daemon API and waits (briefly) for the runs to be picked up again, never for the sweeps or the session reload. */
  const enter = async (paseo: PaseoApi) => {
    await ready;
    await runtime.enter(paseo);
    bridge.attach(paseo);
  };
  const quietly = (label: string, fn: () => Promise<void>) =>
    fn().catch((error) => console.error(`[playbooks] ${label} failed:`, error));
  type PluginWireInput<Value> = Value extends Uint8Array ? Uint8Array : Value;
  // Request/response RPCs only: `server.handle` is overloaded since SDK 0.17 (subscriptions), and this wrapper serves the RPC overload.
  // The handlers are also kept by method name so the host bridge can run a whitelisted action
  // received from another host through the same code path as a local RPC.
  const localHandlers = new Map<string, { contract: PluginRpcContract; handler: (input: unknown, context: PluginHandlerContext) => unknown }>();
  const handle = <I extends ZodType, O extends ZodType>(
    contract: PluginRpcContract<I, O>,
    handler: (input: ZodOutput<I>, context: PluginHandlerContext) => PluginWireInput<ZodInput<O>> | Promise<PluginWireInput<ZodInput<O>>>,
  ) => {
    localHandlers.set(contract.name, { contract: contract as PluginRpcContract, handler: handler as (input: unknown, context: PluginHandlerContext) => unknown });
    server.handle(contract, async (input, context) => {
      await enter(context.paseo);
      try {
        return await handler(input, context);
      } catch (error) {
        if (!(error instanceof UserError)) console.error(`[playbooks] ${contract.name} failed:`, error);
        throw error;
      }
    });
  };

  // Tools: report_step_result and read-only validate_playbooks for step agents; manager tools for agents whose workspace has
  // playbooks (or that already manage a run); common tools for other agents and start_playbook for any
  // workspace agent so it can launch against an explicit checkout even without local playbooks.
  const tools = { manager: managerTools(runtime), common: [getProjectPlaybooksManagerTool(), validateTool(runtime), ...runTools(runtime), resumeGateTool(runtime), deferGateTool(runtime), returnGateTool(runtime)], step: (managerless: boolean) => stepTools(runtime, managerless), projectManager: projectManagerTool(runtime), projectManagerStart: projectManagerStartTools(runtime), gate: gateTool(runtime) };
  const workspaceStart = tools.manager.filter((tool) => tool.name === "start_playbook");
  server.before("agent.session_open", async ({ request }, context) => {
    if (request.purpose === "history") return;
    runtime.noteAgentLabels(request.agentId, request.labels);
    // Only the store is needed here. Do not wait for reconcile: its own sends (resume a step, wake a
    // manager) open sessions that land in this hook, and waiting would deadlock until the RPC timeout.
    await ready;
    void runtime.attach(context.paseo);
    await runtime.sessions.noteOpened(request.agentId);
    // A run with no manager (manager.mode: none) also gives its step agents answer_gate, to put a human gate's question in their conversation.
    if (request.labels[STEP_LABEL]) return { ...request, tools: [...request.tools, ...tools.step(runtime.isManagerlessRun(request.labels["playbooks/run"]))] };
    if (request.labels[GATE_LABEL]) return { ...request, tools: [...request.tools, tools.gate] };
    // The ProjectPlaybooksManager sits on its project's root, which has playbooks: it gets the common tools and list_playbooks / start_playbook, never the rest of a manager's.
    if (request.labels[PROJECT_PLAYBOOKS_MANAGER_LABEL]) return { ...request, tools: [...request.tools, ...tools.common, ...tools.projectManagerStart, tools.projectManager] };
    const manages = runtime.runsOfManager(request.agentId).length > 0 || request.labels["playbooks/manager"] === "true";
    const extra = manages || runtime.hasReservation(request.workspaceId) || (await hasPlaybooks(request.cwd)) ? tools.manager : request.workspaceId ? workspaceStart : [];
    return { ...request, tools: [...request.tools, ...tools.common, ...extra] };
  });

  server.on("agent.turn_started", ({ agent }, context) =>
    quietly("turn_started", async () => {
      await enter(context.paseo);
      runtime.onTurnStarted(agent.id);
    }),
  );
  server.on("agent.turn_ended", ({ agent, outcome }, context) =>
    quietly("turn_ended", async () => {
      await enter(context.paseo);
      await runtime.onTurnEnded(agent.id, outcome.kind, agent.parentAgentId ?? null, outcome.kind === "failed" ? outcome.error.message : undefined);
    }),
  );
  server.on("agent.permission_requested", ({ agent, request }, context) =>
    quietly("permission_requested", async () => {
      await enter(context.paseo);
      await runtime.onPermissionRequested({ id: agent.id, parentAgentId: agent.parentAgentId ?? null }, request);
    }),
  );
  server.on("agent.permission_resolved", ({ agent, requestId }, context) =>
    quietly("permission_resolved", async () => {
      await enter(context.paseo);
      await runtime.onPermissionResolved(agent.id, requestId);
    }),
  );
  server.on("agent.archived", ({ agent }, context) =>
    quietly("agent.archived", async () => {
      await enter(context.paseo);
      await runtime.onAgentArchived(agent.id, agent.parentAgentId);
    }),
  );
  server.on("workspace.created", () => {
    runtime.invalidateWorkspaces();
    invalidateDisplayCache();
  });
  server.on("workspace.archived", ({ workspace }, context) =>
    quietly("workspace.archived", async () => {
      await enter(context.paseo);
      runtime.invalidateWorkspaces();
      invalidateDisplayCache();
      await runtime.onWorkspaceArchived(workspace.id);
    }),
  );

  handle(listPlaybooks, async ({ workspaceId, project }) => {
    // A project with no workspace is read from its root checkout (the Run Playbook form lists every project of the registry).
    const workspace = workspaceId ? await runtime.peekWorkspace(workspaceId) : project ? await runtime.projectCheckout(project) : null;
    if (!workspace) throw new UserError(workspaceId ? "workspace not found" : "project not found");
    const loaded = await loadPlaybooksForDisplay(workspace.workspaceDirectory ?? workspace.projectRootPath, { projectId: workspace.projectId });
    // The profiles on offer come from the project's main checkout, the same for every workspace of the project.
    const offered = await projectProfilesForDisplay(workspace.projectRootPath, workspace.projectId);
    return { ...loaded, projectId: workspace.projectId, profiles: offered.profiles, diagnostics: [...offered.diagnostics, ...loaded.diagnostics.filter((note) => !offered.diagnostics.includes(note))] };
  });
  handle(setProfileRpc, async ({ projectId, profile, active }) => ({ active: await setProjectProfile(projectId, profile, active) }));
  handle(listProjectProfilesRpc, async ({ workspaces }) => {
    const projects = new Map<string, { projectId: string; label: string; root: string }>();
    for (const { projectId, workspaceId } of workspaces) {
      if (projects.has(projectId)) continue;
      const workspace = await runtime.peekWorkspace(workspaceId).catch(() => null);
      if (workspace) projects.set(projectId, { projectId, label: workspace.projectDisplayName || path.basename(workspace.projectRootPath), root: workspace.projectRootPath });
    }
    return { projects: await Promise.all([...projects.values()].map(async ({ projectId, label, root }) => ({ projectId, label, ...(await projectProfilesForDisplay(root, projectId)) }))) };
  });
  handle(createExampleRpc, async ({ workspaceId }) => {
    const workspace = await runtime.lookupWorkspace(workspaceId);
    if (!workspace) throw new UserError("workspace not found");
    return { files: await createStarter(workspace.workspaceDirectory ?? workspace.projectRootPath) };
  });
  // Lean: the heavy text is fetched per step (stepDetailRpc) when the sheet opens. The agents' list_runs / get_run tools are unchanged.
  handle(listRuns, async ({ workspaceId }) => ({ runs: store.list().filter((run) => run.workspaceId === workspaceId && !run.archivedAt).map(leanRun) }));
  handle(stepDetailRpc, async ({ runId, stepId }) => {
    const run = store.get(runId);
    return run ? stepDetail(run, stepId) : null;
  });
  handle(dismissLaunchRpc, async ({ runId }) => {
    await runtime.dismissLaunch(runId);
    bridge.requestPublish();
    return {};
  });
  handle(archiveRunRpc, async ({ runId }) => ({ archivedAt: await runtime.archiveRun(runId) }));
  handle(startRun, async (input) => {
    const result = await runtime.startFromDialog(input);
    bridge.requestPublish();
    return result;
  });
  /** The workspaces among these whose directory has playbooks. */
  const withPlaybooksOf = async (workspaceIds: string[]) => {
    const withPlaybooks: string[] = [];
    for (const workspaceId of workspaceIds) {
      const workspace = await runtime.peekWorkspace(workspaceId).catch(() => null);
      const dir = workspace?.workspaceDirectory ?? workspace?.projectRootPath;
      if (dir && (await hasPlaybooks(dir))) withPlaybooks.push(workspaceId);
    }
    return withPlaybooks;
  };
  handle(headerStateRpc, async ({ workspaceIds }, context) => {
    const withPlaybooks = await withPlaybooksOf(workspaceIds);
    const waiting = store
      .list()
      .filter((run) => !run.archivedAt && run.gates.some(needsReview) && workspaceIds.includes(run.workspaceId))
      .map((run) => run.workspaceId);
    return { withPlaybooks, waiting: [...new Set(waiting)] };
  });
  handle(quotaLimitationRpc, async ({ workspaces }) => runtime.quotaLimitation(workspaces));
  handle(analyticsStateRpc, async ({ days, playbook, projectId, timeZone }) => runtime.analytics({ days, playbook, projectId, timeZone }));
  const overviewState = async () => {
    const launches = await runtime.overviewLaunches();
    const all = store.list();
    const priorities = await runtime.priorityViews(all);
    const runs = all.filter((run) => !run.archivedAt).map((run) => {
      const summary = summarizeRun(run, priorities.get(run.id) ?? null);
      return { ...summary, jobs: summary.jobs.map((job, index) => ({ ...job, followUpPending: runtime.followUpPending(run, run.jobs[index]!) })) };
    });
    return { launches, runs };
  };
  handle(overviewStateRpc, overviewState);
  handle(overviewBadgesRpc, async () => {
    const runs = store.list().filter((run) => !run.archivedAt);
    return {
      count: runs.reduce((count, run) => count + run.gates.filter(needsReview).length, 0),
      badges: [...indexBadges(runs, Date.now())],
    };
  });
  handle(admissionStatusRpc, async ({ runId }) => {
    const stages = runtime.admissionStatus(runId);
    return { stages, stations: stages };
  });
  handle(scriptOutputRpc, async ({ runId, stepId }) => runtime.scriptOutput(runId, stepId));
  handle(markRunSeenRpc, async ({ runId }) => ({ seenAt: await runtime.markSeen(runId) }));
  handle(needsYouRpc, async () => ({
    count: store.list().reduce((count, run) => count + (run.archivedAt ? 0 : run.gates.filter(needsReview).length), 0),
  }));
  handle(listWorkspaceAgents, async ({ workspaceId }) => ({ agents: await runtime.workspaceAgents(workspaceId) }));
  handle(decideGateRpc, async ({ runId, gateId, decision, comment, hostLabel }) => {
    const result = await runtime.decideGate(runId, gateId, {
      decision,
      comment: comment?.trim() || null,
      by: hostLabel,
      via: "panel",
      now: new Date().toISOString(),
    });
    return { alreadyDecided: result.alreadyDecided, decision: result.gate.status };
  });
  handle(deferGateRpc, async ({ runId, gateId, reason, condition, remindAt, hostLabel }) => {
    await runtime.deferGate(runId, gateId, { reason, condition, remindAt: remindAt ?? null }, hostLabel);
    return { deferred: true };
  });
  handle(returnGateRpc, async ({ runId, gateId, note, hostLabel }) => ({ returned: await runtime.returnGate(runId, gateId, hostLabel, note?.trim() || null, "human") }));
  handle(cancelRunRpc, async ({ runId, reason }) => ({
    status: (await runtime.cancelRun(runId, reason?.trim() || "canceled from the panel", "from the panel")).status,
  }));
  handle(startAfterTaskRpc, async ({ runId, taskId }) => {
    const run = await runtime.startAfterTask(runId, taskId);
    return { status: run.after[taskId]?.status ?? "pending" };
  });
  handle(recoverManagerRpc, async ({ runId, expectedManagerId, reason, model }) => runtime.recoverManager(runId, expectedManagerId, reason, model));
  handle(restartRunRpc, async ({ runId, stepId, comment, hostLabel }) => ({
    status: (await runtime.restartRun(runId, stepId, comment?.trim() || null, hostLabel)).run.status,
  }));
  handle(setRunPriorityRpc, async ({ runId, priority, applyToChildren }) => {
    const result = await runtime.setRunPriority(runId, priority, applyToChildren, "the Burn rate limiting tab");
    return { priorityOverride: result.run.priorityOverride, inheritChildPriority: result.run.inheritChildPriority, from: result.from, changed: result.changed, cascaded: result.cascaded };
  });
  handle(resetBurnRateRpc, async (input) => {
    const { erased, at } = await runtime.resetBurnRates(input, "the Burn rate limiting tab");
    return { erased, at };
  });
  handle(setLimitSwitchRpc, async ({ projectId, kind, off }) => runtime.setLimitSwitch(projectId, kind, off, kind === "burnRate" ? "the Burn rate limiting tab" : "the Off hours tab"));
  handle(setRunQuotaExemptRpc, async ({ runId, exempt, applyToChildren }) => {
    const result = await runtime.setRunQuotaExempt(runId, exempt, applyToChildren, "the Runs view");
    return { quotaExempt: result.run.quotaExempt, inheritChildExempt: result.run.inheritChildExempt, from: result.from, changed: result.changed, cascaded: result.cascaded };
  });
  handle(retryStepRpc, async ({ runId, stepId }) => {
    await runtime.askManagerToRetry(runId, stepId);
    return { queued: true };
  });
  handle(listProjectManagersRpc, async () => ({ managers: await runtime.projectManagerStatuses() }));
  handle(workspaceExecutionsRpc, async () => ({ choices: (await workspaceExecutions()).map(({ id, label }) => ({ id, label })) }));
  handle(openProjectManagerRpc, ({ projectId, executionId }) => runtime.openProjectManager(projectId, executionId));
  handle(listProjectPlaybooksManagersRpc, async ({ workspaces }) => ({ projects: await runtime.projectManagerProjects(workspaces) }));
  handle(openProjectPlaybooksManagerRpc, ({ workspaceId }) => runtime.openProjectPlaybooksManager(workspaceId));
  handle(restartProjectPlaybooksManagerRpc, ({ workspaceId }) => runtime.restartProjectPlaybooksManager(workspaceId));
  handle(saveProjectPlaybooksManagerAttachmentRpc, async (input) => ({ path: await saveAttachment(input) }));
  handle(readRichImageRpc, async ({ path: file }) => readRichImage({ path: file }, richImageRoots(await runtime.workspaceDirectories(), homedir())));
  handle(createProjectPlaybooksManagerFilesRpc, async ({ workspaceId }) => ({ files: await createProjectPlaybooksManagerStarter(await runtime.projectRootOf(workspaceId)) }));
  handle(pauseRunRpc, async ({ runId }) => ({ pausedAt: (await runtime.pauseRun(runId)).pausedAt }));
  handle(overrideQuotaRpc, async ({ provider, minutes }) => runtime.overrideQuota(provider, minutes));
  handle(resumeRunRpc, async ({ runId }) => ({ pausedAt: (await runtime.resumeRun(runId)).pausedAt }));
  handle(nudgeStepRpc, async ({ runId, stepId, message }) => {
    await runtime.nudgeStep(runId, stepId, message, true);
    return { sent: true };
  });

  handle(addFanoutItemRpc, async ({ runId, stepId, item }) => ({ key: (await runtime.addFanoutItem({ runId, stepId, item, by: null })).key }));

  return async () => {
    await Promise.allSettled([bridge.dispose(), runtime.dispose()]);
  };
}
