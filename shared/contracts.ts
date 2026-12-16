import { LaunchBlockerSchema, StartAfterSchema } from "./start-conditions";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { AnalyticsSchema } from "./analytics";
import { WorkspaceBadgesSchema } from "./workspace-badges";
import { HostBridgeLaunchSchema } from "./host-bridge";
import { QuotaLimitationSchema } from "./quota-limitation";
import { AdmissionStatusSchema, PlaybookEntrySchema, ProfileInfoSchema, RoleSchema, RunSchema, GateWaitConditionSchema, StepSchema, RunSummarySchema, ScriptOutputSchema, VarValueSchema } from "./types";

/** A project of the daemon's registry, by id and root checkout: for a project that has no workspace. */
export const ProjectCheckoutSchema = z.object({ id: z.string(), root: z.string() });

export const listPlaybooks = defineRpc({
  name: "playbooks.list",
  input: z.object({
    workspaceId: z.string(),
    /** A project with no workspace (`workspaceId` empty): its id and root checkout, which must be in the daemon's project registry. */
    project: ProjectCheckoutSchema.optional(),
  }),
  output: z.object({
    roots: z.array(z.string()),
    exists: z.boolean(),
    entries: z.array(PlaybookEntrySchema),
    /** The workspace's project, whose profile setting applies to it. */
    projectId: z.string().default(""),
    /** Profiles of the project's main checkout, active or not. */
    profiles: z.array(ProfileInfoSchema).default([]),
    /** Layout notes (legacy folder, ambiguous ids...). */
    diagnostics: z.array(z.string()).default([]),
  }),
});

/** Turns a profile on or off for a project: the choice is the user's and applies to every workspace of the project. */
export const setProfileRpc = defineRpc({
  name: "playbooks.set-profile",
  input: z.object({ projectId: z.string(), profile: z.string(), active: z.boolean() }),
  output: z.object({ active: z.array(z.string()) }),
});

export const ProjectProfilesSchema = z.object({
  projectId: z.string(),
  label: z.string(),
  /** Profiles of the project's main checkout, active or not. `default` comes first (active unless turned off). */
  profiles: z.array(ProfileInfoSchema),
  diagnostics: z.array(z.string()).default([]),
});
export type ProjectProfiles = z.infer<typeof ProjectProfilesSchema>;

/** The given projects (each by one of its workspaces) with the profiles their main checkout offers and which are active. */
export const listProjectProfilesRpc = defineRpc({
  name: "playbooks.list-profiles",
  input: z.object({ workspaces: z.array(z.object({ projectId: z.string(), workspaceId: z.string() })) }),
  output: z.object({ projects: z.array(ProjectProfilesSchema) }),
});

/** The human restarts a project's ProjectPlaybooksManager: the old agent is archived and a new one starts from its saved hand-off. */
export const restartProjectPlaybooksManagerRpc = defineRpc({
  name: "project_manager.restart",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ projectId: z.string(), workspaceId: z.string(), agentId: z.string(), created: z.boolean() }),
});

/** Writes the starter playbook into a workspace that has none. */
export const createExampleRpc = defineRpc({
  name: "playbooks.create-example",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ files: z.array(z.string()) }),
});

export const listRuns = defineRpc({
  name: "runs.list",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ runs: z.array(RunSchema) }),
});

/** The full text of one step the lean list left out (ADR 2026-11-13-lean-list-runs): attempt prompts, reports, inputs and last messages, the step's prompt and its role's instructions. The step sheet fetches it when it opens. */
export const stepDetailRpc = defineRpc({
  name: "runs.step-detail",
  input: z.object({ runId: z.string(), stepId: z.string() }),
  output: z.object({ state: RunSchema.shape.steps.valueType, step: StepSchema, role: RoleSchema.nullable() }).nullable(),
});

/** The live output of a script step: what its running check printed so far and the last checks. The step sheet polls it. */
export const scriptOutputRpc = defineRpc({
  name: "runs.script-output",
  input: z.object({ runId: z.string(), stepId: z.string() }),
  output: ScriptOutputSchema,
});

/** The admission checks of a pipeline's stages (`queue.admit`), by stage id. The stage view polls it. */
export const admissionStatusRpc = defineRpc({
  name: "runs.admission",
  input: z.object({ runId: z.string() }),
  output: z.object({
    stages: z.record(z.string(), AdmissionStatusSchema),
    /** Deprecated name of `stages`, sent next to it (ADR 2026-11-12-stage-batch-rename). */
    stations: z.record(z.string(), AdmissionStatusSchema).optional(),
  }),
});

export const startRun = defineRpc({
  name: "runs.start",
  input: z.object({
    after: StartAfterSchema.optional(),
    workspaceId: z.string(),
    /** With an empty `workspaceId`: the project with no workspace to start in; the run always gets a new workspace (`agentId` and `sameWorkspace` are ignored). */
    project: ProjectCheckoutSchema.optional(),
    playbook: z.string(),
    inputs: z.record(z.string(), VarValueSchema),
    /** Start even when an active run of this playbook has the same inputs. */
    force: z.boolean().default(false),
    /** Manage the run with this agent of the workspace. */
    agentId: z.string().optional(),
    /** Without agentId: true = a new manager agent in this workspace; false = a new worktree with a new manager. */
    sameWorkspace: z.boolean().default(false),
    /** Title of the new workspace (only when one is created, not with agentId or sameWorkspace); empty: the default title. */
    workspaceName: z.string().max(200).optional(),
    /** A host catalog choice for this run’s new workspace. Unset uses the playbook’s configuration. */
    executionId: z.string().min(1).optional(),
    /** This run's queue priority, overriding the playbook's `quota_limit.priority` (same range and meaning as start_playbook's `priority`); unset: the playbook's. */
    priority: z.number().int().min(-1000).max(1000).optional(),
  }),
  output: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("started"),
      workspaceId: z.string(),
      managerAgentId: z.string(),
      runId: z.string(),
      /** The agent was busy: it receives the kickoff when its current turn ends. */
      queued: z.boolean().default(false),
    }),
    z.object({ status: z.literal("deferred"), workspaceId: z.null(), runId: z.string(), blockers: z.array(LaunchBlockerSchema) }),
    z.object({ status: z.literal("preparing"), workspaceId: z.string(), runId: z.string() }),
    z.object({ status: z.literal("duplicate"), runId: z.string(), message: z.string() }),
  ]),
});

/** Agents of a workspace that can manage a run (step agents excluded), most recent first. */
export const listWorkspaceAgents = defineRpc({
  name: "agents.list",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({
    agents: z.array(
      z.object({ id: z.string(), title: z.string().nullable(), provider: z.string(), status: z.string(), managing: z.string().nullable() }),
    ),
  }),
});

/** For the header buttons: which of these workspaces have playbooks, and which have a gate waiting. */
export const headerStateRpc = defineRpc({
  name: "header.state",
  input: z.object({ workspaceIds: z.array(z.string()) }),
  output: z.object({ withPlaybooks: z.array(z.string()), waiting: z.array(z.string()) }),
});

export const decideGateRpc = defineRpc({
  name: "gates.decide",
  input: z.object({
    runId: z.string(),
    gateId: z.string(),
    /** A choice id of the gate ("approved" / "rejected" by default). */
    decision: z.string(),
    comment: z.string().optional(),
    hostLabel: z.string(),
  }),
  output: z.object({ alreadyDecided: z.boolean(), decision: z.string() }),
});

/** Sets an open gate aside in Waiting with a reason and what it waits for. The gate stays open and decidable. */
export const deferGateRpc = defineRpc({
  name: "gates.defer",
  input: z.object({
    runId: z.string(),
    gateId: z.string(),
    reason: z.string(),
    condition: GateWaitConditionSchema,
    remindAt: z.string().nullable().optional(),
    hostLabel: z.string(),
  }),
  output: z.object({ deferred: z.boolean() }),
});

/** Brings a deferred gate back to Needs you. */
export const returnGateRpc = defineRpc({
  name: "gates.return",
  input: z.object({ runId: z.string(), gateId: z.string(), note: z.string().optional(), hostLabel: z.string() }),
  output: z.object({ returned: z.boolean() }),
});

export const cancelRunRpc = defineRpc({
  name: "runs.cancel",
  input: z.object({ runId: z.string(), reason: z.string().optional() }),
  output: z.object({ status: z.string() }),
});

/** Pauses an active run (drain): no step starts and its manager is not woken until resume. */
export const pauseRunRpc = defineRpc({
  name: "runs.pause",
  input: z.object({ runId: z.string() }),
  output: z.object({ pausedAt: z.string().nullable() }),
});

/** Resumes a paused run: its manager is woken with what happened meanwhile. */
export const resumeRunRpc = defineRpc({
  name: "runs.resume",
  input: z.object({ runId: z.string() }),
  output: z.object({ pausedAt: z.string().nullable() }),
});

/** "Continue anyway": for a limited time, steps of runs that use the provider start despite the quota pacing (ADR 2026-11-20-rate-limiting). Does not lift the global step or playbook limits. */
export const overrideQuotaRpc = defineRpc({
  name: "rate_limits.override_quota",
  input: z.object({ provider: z.string(), minutes: z.number().int().min(1).max(1440).optional() }),
  output: z.object({ until: z.string() }),
});

/** Hides a finished run from the panel. Its saved state and its agents (manager and steps) are kept. */
export const archiveRunRpc = defineRpc({
  name: "runs.archive",
  input: z.object({ runId: z.string() }),
  output: z.object({ archivedAt: z.string() }),
});

/** Hides a terminal launch reservation while preserving its saved diagnostics. */
export const dismissLaunchRpc = defineRpc({
  name: "launches.dismiss",
  input: z.object({ runId: z.string() }),
  output: z.object({}),
});

/** Starts a manual after-task of a finished run; its manager is woken to run it. */
export const startAfterTaskRpc = defineRpc({
  name: "after.start",
  input: z.object({ runId: z.string(), taskId: z.string() }),
  output: z.object({ status: z.string() }),
});

export const retryStepRpc = defineRpc({
  name: "steps.retry",
  input: z.object({ runId: z.string(), stepId: z.string() }),
  output: z.object({ queued: z.boolean() }),
});

export const nudgeStepRpc = defineRpc({
  name: "steps.nudge",
  input: z.object({ runId: z.string(), stepId: z.string(), message: z.string().min(1) }),
  output: z.object({ sent: z.boolean() }),
});

/** Adds one item to a running fan-out step, from the panel (a human). */
export const addFanoutItemRpc = defineRpc({
  name: "steps.add_fanout_item",
  input: z.object({ runId: z.string(), stepId: z.string(), item: z.union([z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))]) }),
  output: z.object({ key: z.string() }),
});

/** Reopens a finished run from a step: the step and what follows run again, with the same manager. */
export const restartRunRpc = defineRpc({
  name: "runs.restart",
  input: z.object({ runId: z.string(), stepId: z.string(), comment: z.string().optional(), hostLabel: z.string() }),
  output: z.object({ status: z.string() }),
});

/** Sets or clears a run's manual quota priority from the Burn rate limiting tab (also the set_run_priority agent tool). */
export const setRunPriorityRpc = defineRpc({
  name: "runs.set_priority",
  input: z.object({ runId: z.string(), priority: z.number().int().min(-1000).max(1000).nullable(), applyToChildren: z.boolean().optional() }),
  output: z.object({ priorityOverride: z.number().nullable(), inheritChildPriority: z.boolean(), from: z.number().nullable(), changed: z.boolean(), cascaded: z.number().int() }),
});

/** Erases the learned burn rate of a playbook, or one step's learned duration, or of every playbook (`all`), from the Burn rate limiting tab (also the reset_burn_rate agent tool). Exactly one of a playbook or `all` (checked by the runtime). Idempotent. */
export const resetBurnRateRpc = defineRpc({
  name: "quota.reset_burn_rate",
  input: z.object({ playbook: z.string().trim().min(1).optional(), step: z.string().trim().min(1).optional(), all: z.boolean().optional() }),
  output: z.object({ erased: z.object({ entries: z.number().int(), steps: z.number(), ms: z.number() }), at: z.string() }),
});

/** Exempts a run from burn rate limiting, or puts it back under the limits, from the Runs view (also the set_run_quota_exempt agent tool). */
export const setRunQuotaExemptRpc = defineRpc({
  name: "runs.set_exempt",
  input: z.object({ runId: z.string(), exempt: z.boolean(), applyToChildren: z.boolean().optional() }),
  output: z.object({ quotaExempt: z.boolean(), inheritChildExempt: z.boolean(), from: z.boolean(), changed: z.boolean(), cascaded: z.number().int() }),
});

/** Manager-only quota recovery, also available as the recover_manager agent tool. */
export const recoverManagerRpc = defineRpc({
  name: "runs.recover_manager",
  input: z.object({ runId: z.string(), expectedManagerId: z.string().min(1), reason: z.string().min(1), model: z.string().optional() }),
  output: z.object({
    changed: z.boolean(), blocked: z.boolean().optional(), from: z.string(), to: z.string(),
    target: z.string(), thinking: z.string().nullable(), reason: z.string(), at: z.string(), takeoverPending: z.boolean(),
  }),
});

/**
 * For the Playbooks screen: a summary of the runs of every workspace on this host that are not
 * archived, whatever their status. Summaries, not runs: see RunSummarySchema.
 */
export const overviewStateRpc = defineRpc({
  name: "overview.state",
  input: z.object({}),
  output: z.object({
    runs: z.array(RunSummarySchema),
    launches: z.array(HostBridgeLaunchSchema).default([]),
  }),
});

/** Marks a finished run as seen (opened from the Playbooks screen). */
export const markRunSeenRpc = defineRpc({
  name: "runs.seen",
  input: z.object({ runId: z.string() }),
  output: z.object({ seenAt: z.string().nullable() }),
});

/** For the sidebar badge: how many gates wait for a human on this host. */
export const needsYouRpc = defineRpc({
  name: "overview.needs-you",
  input: z.object({}),
  output: z.object({ count: z.number().int() }),
});

/** The sidebar count and one compact badge entry per marked workspace. */
export const overviewBadgesRpc = defineRpc({
  name: "overview.badges",
  input: z.object({}),
  output: z.object({
    count: z.number().int(),
    badges: z.array(z.tuple([z.string(), WorkspaceBadgesSchema])),
  }),
});

/** Where the tokens went, summed over the runs on disk (archived ones too): by playbook, step, role and model. */
export const analyticsStateRpc = defineRpc({
  name: "analytics.state",
  input: z.object({ days: z.number().int().positive().optional(), playbook: z.string().optional(), projectId: z.string().optional(), timeZone: z.string().optional() }),
  output: AnalyticsSchema,
});

/** Switches a project's burn rate limiting or off hours off, or back on, from their tabs (ADR 2026-12-01-project-limit-switches). Idempotent. */
export const setLimitSwitchRpc = defineRpc({
  name: "quota.set_limit_switch",
  input: z.object({ projectId: z.string().min(1), kind: z.enum(["burnRate", "offHours"]), off: z.boolean() }),
  output: z.object({ changed: z.boolean(), off: z.boolean() }),
});

/** The Burn rate limiting tab: the resolved limits per project, and per provider its usage windows, allowed-so-far values, reservations, headroom, held runs and exhausted marks. */
export const quotaLimitationRpc = defineRpc({
  name: "quota.limitation",
  /** One workspace per project to resolve the limits of (the panel's projects); without any, no project is listed. */
  input: z.object({ workspaces: z.array(z.object({ projectId: z.string(), workspaceId: z.string() })).default([]) }),
  output: QuotaLimitationSchema,
});

/** One project of the ProjectPlaybooksManager column: its ProjectPlaybooksManager files, agent (if created) and active runs. */
export const ProjectPlaybooksManagerProjectSchema = z.object({
  projectId: z.string(),
  /** A workspace of the project, to address it with. */
  workspaceId: z.string(),
  label: z.string(),
  /** The project has a `project_manager/` folder in its playbooks folder. */
  configured: z.boolean(),
  errors: z.array(z.string()),
  agentId: z.string().nullable(),
  activeRuns: z.number(),
  /** Open gates of the project's runs that wait for a human (absent from an older plugin). */
  needYou: z.number().default(0),
  /** The ProjectPlaybooksManager's conversation is being compacted right now (absent from an older plugin). */
  compacting: z.boolean().default(false),
});
export type ProjectPlaybooksManagerProject = z.infer<typeof ProjectPlaybooksManagerProjectSchema>;

/** The given projects (each by one of its workspaces) with their ProjectPlaybooksManager state. */
export const listProjectPlaybooksManagersRpc = defineRpc({
  name: "project_manager.list",
  input: z.object({ workspaces: z.array(z.object({ projectId: z.string(), workspaceId: z.string() })) }),
  output: z.object({ projects: z.array(ProjectPlaybooksManagerProjectSchema) }),
});

/** Conversation status for the project manager dropdown. */
export const listProjectManagersRpc = defineRpc({
  name: "project-manager.list",
  input: z.object({}),
  output: z.object({
    managers: z.array(z.object({
      projectId: z.string(),
      status: z.enum(["waiting", "running", "failed", "attention", "idle"]),
    })),
  }),
});

export const workspaceExecutionsRpc = defineRpc({
  // Keep the existing wire name for the project manager and Run Playbook pickers.
  name: "project-manager.executions",
  input: z.object({}),
  output: z.object({ choices: z.array(z.object({ id: z.string(), label: z.string() })) }),
});

/** Resolves a registered project and creates or reuses its manager conversation. */
export const openProjectManagerRpc = defineRpc({
  name: "project-manager.open",
  input: z.object({ projectId: z.string(), executionId: z.string().optional() }),
  output: z.object({ projectId: z.string(), workspaceId: z.string(), agentId: z.string(), created: z.boolean() }),
});

/** Opens a project's ProjectPlaybooksManager: creates its hidden workspace and agent on first use, and returns the agent to chat with. */
export const openProjectPlaybooksManagerRpc = defineRpc({
  name: "project_manager.open",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ projectId: z.string(), workspaceId: z.string(), agentId: z.string(), created: z.boolean() }),
});

/** Writes the starter `project_manager/` files into the project of a workspace that has none. */
export const createProjectPlaybooksManagerFilesRpc = defineRpc({
  name: "project_manager.create-files",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ files: z.array(z.string()) }),
});

/** Saves a file pasted into the ProjectPlaybooksManager chat on the host and returns its path (images go to the agent as image blocks instead). */
export const saveProjectPlaybooksManagerAttachmentRpc = defineRpc({
  name: "project_manager.save-attachment",
  input: z.object({ fileName: z.string().min(1), dataBase64: z.string().min(1) }),
  output: z.object({ path: z.string() }),
});

/** Reads an image a reply or gate body points at by path, under the host's allowed roots, and returns it as a data URL. */
export const readRichImageRpc = defineRpc({
  name: "rich.read-image",
  input: z.object({ path: z.string().min(1).max(4096) }),
  output: z.object({ dataUrl: z.string(), bytes: z.number() }),
});
