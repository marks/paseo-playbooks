import { z } from "zod";
import { LaunchBlockerSchema } from "./start-conditions";
import { RunSummarySchema } from "./types";

/** Version of the plugin-only host bridge carried in Paseo workspace metadata. */
export const HOST_BRIDGE_VERSION = 1;

/** Plugin-owned workspace metadata key holding one host's hot Playbooks state. */
export const HOST_BRIDGE_SNAPSHOT_KEY = "playbooks.host-overview";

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
