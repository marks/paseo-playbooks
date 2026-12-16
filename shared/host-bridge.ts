import { z } from "zod";
import { LaunchBlockerSchema } from "./start-conditions";
import { RunSummarySchema } from "./types";

/** Version of the plugin-only host bridge carried in Paseo workspace metadata. */
export const HOST_BRIDGE_VERSION = 1;

/** Plugin-owned workspace metadata key holding one host's hot Playbooks state. */
export const HOST_BRIDGE_SNAPSHOT_KEY = "playbooks.host-overview";
/** Prefix of the per-operation command keys a client writes to the owning host's workspace. */
export const HOST_BRIDGE_COMMAND_PREFIX = "playbooks.host-cmd.";
/** Prefix of the per-operation result keys the owning host writes back. */
export const HOST_BRIDGE_RESULT_PREFIX = "playbooks.host-result.";

/** A pending or reserved launch, as shown before its run exists. Mirrors `overviewStateRpc`'s launches. */
export const HostBridgeLaunchSchema = z.object({
  runId: z.string(),
  playbook: z.string(),
  projectId: z.string().nullable(),
  workspaceId: z.string().nullable(),
  managerAgentId: z.string().nullable(),
  waiting: z.boolean(),
  error: z.string().nullable(),
  dismissible: z.boolean().default(false),
  deferred: z.enum(["deferred", "blocked"]).optional(),
  blockers: z.array(LaunchBlockerSchema).default([]),
});
export type HostBridgeLaunch = z.infer<typeof HostBridgeLaunchSchema>;
export type HostBridgeLaunchInput = z.input<typeof HostBridgeLaunchSchema>;

/** What a daemon's plugin publishes on a workspace: its non-done runs and the host's pending launches. */
export const HostBridgeSnapshotSchema = z.object({
  v: z.literal(HOST_BRIDGE_VERSION),
  updatedAt: z.string(),
  runs: z.array(RunSummarySchema),
  launches: z.array(HostBridgeLaunchSchema).default([]),
});
export type HostBridgeSnapshot = z.infer<typeof HostBridgeSnapshotSchema>;

/** A run or gate action sent to the host that owns it, carried by workspace metadata. */
export const HostBridgeCommandSchema = z.object({
  v: z.literal(HOST_BRIDGE_VERSION),
  id: z.string().min(1).max(128),
  /** Always the Playbooks plugin: keeps another plugin's metadata keys from masquerading as commands. */
  source: z.literal("paseo-playbooks"),
  method: z.string().min(1),
  input: z.unknown(),
  requestedAt: z.string(),
});
export type HostBridgeCommand = z.infer<typeof HostBridgeCommandSchema>;

/** The owning host's answer to a command. */
export const HostBridgeResultSchema = z.object({
  v: z.literal(HOST_BRIDGE_VERSION),
  ok: z.boolean(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  at: z.string().optional(),
});
export type HostBridgeResult = z.infer<typeof HostBridgeResultSchema>;

/**
 * RPC methods a remote host accepts through the metadata command inbox. Only run/gate/launch
 * actions reachable from the Runs view: no settings, discovery or start-run methods.
 */
/**
 * Only the actions the multi-host Runs view actually sends. The workspace panel, step sheet and
 * graph stay host-scoped, so their richer actions are deliberately not routable across hosts.
 */
export const HOST_BRIDGE_ACTIONS: ReadonlySet<string> = new Set([
  "gates.decide",
  "gates.defer",
  "gates.return",
  "runs.archive",
  "runs.seen",
  "runs.set_priority",
  "runs.set_exempt",
  "launches.dismiss",
]);

/** A command older than this is expired and refused by its owner. */
export const HOST_BRIDGE_COMMAND_TTL_MS = 120_000;
/** A result kept longer than this is stale cleanup for the owner. */
export const HOST_BRIDGE_RESULT_TTL_MS = 300_000;
/** How long the client waits for a remote action's result. */
export const HOST_BRIDGE_COMMAND_TIMEOUT_MS = 20_000;
