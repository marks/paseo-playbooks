/**
 * The host identity the Playbooks screen carries on merged runs and launches, and the pure
 * extraction of another host's published bridge snapshots from native Paseo workspace metadata.
 * `serverId` is null for the screen's own host, so its actions stay local RPCs instead of going
 * through the metadata bridge (`client/host-bridge.ts`).
 */

import { HOST_BRIDGE_SNAPSHOT_KEY, HostBridgeSnapshotSchema, type HostBridgeLaunch } from "../shared/host-bridge";
import type { RunSummary } from "../shared/types";

/** A host as shown in the Playbooks screen. `serverId` is null for the screen's own host, so local actions stay local RPCs. */
export interface HostRef {
  serverId: string | null;
  label: string;
  online: boolean;
}

/** A host an action or navigation must be sent to; `serverId` is non-null only for another daemon. */
export interface HostVia extends HostRef {
  serverId: string;
  workspaceId: string | null;
}

export type HostedRun = RunSummary & { hostInfo?: HostRef };
export type HostedLaunch = HostBridgeLaunch & { hostInfo?: HostRef };

export function hostOf(item: unknown): HostRef | undefined {
  if (typeof item !== "object" || item === null || !("hostInfo" in item)) return undefined;
  return (item as { hostInfo?: HostRef }).hostInfo;
}

export function withHost<T extends object>(item: T, host: HostRef): T & { hostInfo: HostRef } {
  return { ...item, hostInfo: host };
}

export function viaOfRun(run: { workspaceId?: string | null }): HostVia | undefined {
  const host = hostOf(run);
  if (!host?.serverId) return undefined;
  return { ...host, serverId: host.serverId, workspaceId: run.workspaceId ?? null };
}

export function viaOfLaunch(launch: HostBridgeLaunch): HostVia | undefined {
  const host = hostOf(launch);
  if (!host?.serverId) return undefined;
  return { ...host, serverId: host.serverId, workspaceId: launch.workspaceId };
}

export function hostKey(item: unknown, id = (item as { id?: string } | null)?.id ?? ""): string {
  return `${hostOf(item)?.serverId ?? "local"}:${id}`;
}

/** The part of a peer workspace the bridge reads: native Paseo workspace fields plus plugin metadata. */
export interface PeerWorkspace {
  id: string;
  name?: string | null;
  title?: string | null;
  projectId?: string | null;
  projectDisplayName?: string | null;
  projectCustomName?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface PeerWorkspaceInfo {
  id: string;
  label: string;
  projectId: string;
  projectLabel: string;
}

export interface PeerOverview {
  runs: HostedRun[];
  launches: HostedLaunch[];
  workspaces: PeerWorkspaceInfo[];
  updatedAt: string | null;
}

/**
 * Reads one host's published bridge snapshots out of its native workspace metadata. Every workspace
 * can carry a snapshot (its runs and the host's launches); invalid or older snapshots are ignored.
 */
export function peerOverviewFromWorkspaces(workspaces: readonly PeerWorkspace[], host: HostRef): PeerOverview {
  const runs = new Map<string, HostedRun>();
  const launches = new Map<string, { launch: HostedLaunch; updatedAt: string }>();
  const infos: PeerWorkspaceInfo[] = [];
  let updatedAt: string | null = null;
  for (const workspace of workspaces) {
    infos.push({
      id: workspace.id,
      label: workspace.title || workspace.name || workspace.id,
      projectId: workspace.projectId ?? "",
      projectLabel: workspace.projectCustomName || workspace.projectDisplayName || workspace.projectId || "",
    });
    const raw = workspace.metadata?.[HOST_BRIDGE_SNAPSHOT_KEY];
    if (raw == null) continue;
    const parsed = HostBridgeSnapshotSchema.safeParse(raw);
    if (!parsed.success) continue;
    const snapshot = parsed.data;
    if (!updatedAt || snapshot.updatedAt > updatedAt) updatedAt = snapshot.updatedAt;
    for (const run of snapshot.runs) {
      const key = `${run.workspaceId}:${run.id}`;
      if (!runs.has(key)) runs.set(key, withHost(run, host));
    }
    for (const launch of snapshot.launches) {
      const current = launches.get(launch.runId);
      if (!current || snapshot.updatedAt >= current.updatedAt) {
        launches.set(launch.runId, { launch: withHost(launch, host), updatedAt: snapshot.updatedAt });
      }
    }
  }
  return { runs: [...runs.values()], launches: [...launches.values()].map(({ launch }) => launch), workspaces: infos, updatedAt };
}
