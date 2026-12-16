import { getPaseoClient, useRpc } from "@getpaseo/plugin/client";
import type { PluginRpcContract } from "@getpaseo/plugin";
import { useCallback, useEffect, useState } from "react";
import type { ZodType, output as ZodOutput } from "zod";
import {
  HOST_BRIDGE_COMMAND_PREFIX,
  HOST_BRIDGE_COMMAND_TIMEOUT_MS,
  HOST_BRIDGE_RESULT_PREFIX,
  HOST_BRIDGE_VERSION,
  HostBridgeResultSchema,
} from "../shared/host-bridge";
import type { PaseoApi } from "@getpaseo/client";
import { peerOverviewFromWorkspaces, type HostVia, type HostedLaunch, type HostedRun, type PeerWorkspace, type PeerWorkspaceInfo } from "./peer-snapshot";

export interface PeerHostSummary {
  serverId: string;
  label: string;
  status: string;
}

export interface PeerHostState {
  serverId: string;
  label: string;
  online: boolean;
  loading: boolean;
  runs: HostedRun[];
  launches: HostedLaunch[];
  workspaces: PeerWorkspaceInfo[];
  error: string | null;
  updatedAt: string | null;
}

const COMMAND_POLL_MS = 300;
const PUBLISH_DEBOUNCE_MS = 150;

/** The error text the peer host reports, for the problem line and command answers. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function operationId(): string {
  const random = Math.random().toString(36).slice(2, 12);
  return `${Date.now().toString(36)}-${random}`;
}

/** How a hook folds the observer's changes into its per-host map: the fields that are not state. */
function mergeHostState(previous: PeerHostState | undefined, serverId: string, label: string, online: boolean, patch: Partial<PeerHostState>): PeerHostState {
  return {
    loading: false,
    runs: [],
    launches: [],
    workspaces: [],
    error: null,
    updatedAt: null,
    ...previous,
    ...patch,
    serverId,
    label,
    online,
  };
}

/**
 * Subscribes to each online peer's native Paseo workspace list and reports its published Playbooks
 * state, batching bursts of updates into one read. `getClient` is injected so tests stand in for
 * `getPaseoClient`. Offline peers report once and are not read; their last known state is the
 * hook's to keep. Returns a function that aborts every subscription.
 */
export function watchPeerHostOverviews(
  peers: readonly PeerHostSummary[],
  getClient: (serverId: string) => PaseoApi,
  update: (serverId: string, label: string, online: boolean, patch: Partial<PeerHostState>) => void,
): () => void {
  const lifetime = new AbortController();
  const cleanups: Array<() => void> = [];
  for (const peer of peers) {
    if (peer.status !== "online") {
      update(peer.serverId, peer.label, false, { loading: false });
      continue;
    }
    let api: PaseoApi;
    try {
      api = getClient(peer.serverId);
    } catch (error) {
      update(peer.serverId, peer.label, false, { loading: false, error: errorText(error) });
      continue;
    }
    const workspaces = new Map<string, PeerWorkspace>();
    let publishTimer: ReturnType<typeof setTimeout> | null = null;
    const publishNow = () => {
      if (lifetime.signal.aborted) return;
      const overview = peerOverviewFromWorkspaces([...workspaces.values()], { serverId: peer.serverId, label: peer.label, online: true });
      update(peer.serverId, peer.label, true, {
        loading: false,
        runs: overview.runs,
        launches: overview.launches,
        workspaces: overview.workspaces,
        updatedAt: overview.updatedAt,
        error: null,
      });
    };
    // A burst of workspace updates (a fresh connection, the plugin's own snapshot writes) collapses into one read.
    const publish = () => {
      if (publishTimer) return;
      publishTimer = setTimeout(() => {
        publishTimer = null;
        publishNow();
      }, PUBLISH_DEBOUNCE_MS);
      (publishTimer as unknown as { unref?: () => void }).unref?.();
    };
    update(peer.serverId, peer.label, true, { loading: true });
    // The bridge snapshot is a workspace metadata key, which no workspace-list filter can select,
    // so the whole host list is read (background workspaces included) and then re-scanned live.
    let listing: ReturnType<PaseoApi["workspaces"]["list"]>;
    try {
      listing = api.workspaces.list({ filter: { includeBackground: true }, subscribe: {} });
    } catch (error) {
      update(peer.serverId, peer.label, false, { loading: false, error: errorText(error) });
      continue;
    }
    void listing
      .then(({ subscription, entries }) => {
        if (!subscription) {
          if (!lifetime.signal.aborted) update(peer.serverId, peer.label, true, { loading: false, error: "host does not support workspace subscriptions" });
          return;
        }
        if (lifetime.signal.aborted) return void subscription.release();
        for (const workspace of entries) workspaces.set(workspace.id, workspace as PeerWorkspace);
        publish();
        const readRest = async (cursor: string | null | undefined) => {
          let next = cursor;
          while (next && !lifetime.signal.aborted) {
            const page = await api.workspaces.list({ filter: { includeBackground: true }, page: { limit: 200, cursor: next } });
            if (lifetime.signal.aborted) return;
            for (const workspace of page.entries) workspaces.set(workspace.id, workspace as PeerWorkspace);
            publish();
            next = page.pageInfo?.hasMore ? page.pageInfo.nextCursor : null;
          }
        };
        const stop = subscription.subscribe({
          snapshot: (page) => {
            if (lifetime.signal.aborted) return;
            for (const workspace of page.entries) workspaces.set(workspace.id, workspace as PeerWorkspace);
            publish();
            if (page.pageInfo?.hasMore) void readRest(page.pageInfo.nextCursor).catch((error) => {
              if (!lifetime.signal.aborted) update(peer.serverId, peer.label, true, { loading: false, error: errorText(error) });
            });
          },
          update: (message) => {
            if (lifetime.signal.aborted || message.type !== "workspace_update") return;
            const payload = message.payload;
            if (payload.kind === "upsert") {
              workspaces.set(payload.workspace.id, payload.workspace as PeerWorkspace);
              publish();
            } else if (payload.kind === "remove") {
              workspaces.delete(payload.id);
              publish();
            }
          },
          error: (error) => {
            if (!lifetime.signal.aborted) update(peer.serverId, peer.label, true, { loading: false, error: errorText(error) });
          },
        });
        cleanups.push(() => {
          stop();
          void subscription.release().catch(() => undefined);
        });
        return undefined;
      })
      .catch((error) => {
        if (!lifetime.signal.aborted) update(peer.serverId, peer.label, peer.status === "online", { loading: false, error: errorText(error) });
      });
  }
  return () => {
    lifetime.abort();
    for (const cleanup of cleanups) cleanup();
  };
}

/**
 * Reads the published Playbooks snapshots of other connected hosts (see
 * `docs/adrs/2026-12-16-multi-host-playbooks-view.md`) through each host's native Paseo workspace
 * list. A host keeps its last known state while it is offline.
 */
export function usePeerHostOverviews(peers: readonly PeerHostSummary[], revision = 0): { byHost: ReadonlyMap<string, PeerHostState>; refresh(): void } {
  const [byHost, setByHost] = useState<Map<string, PeerHostState>>(() => new Map());
  const [localRevision, setLocalRevision] = useState(0);
  const key = peers.map((peer) => `${peer.serverId}:${peer.label}:${peer.status}`).join("|") + `|${revision}|${localRevision}`;

  useEffect(() => {
    return watchPeerHostOverviews(peers, getPaseoClient, (serverId, label, online, patch) => {
      setByHost((current) => {
        const next = new Map(current);
        next.set(serverId, mergeHostState(current.get(serverId), serverId, label, online, patch));
        return next;
      });
    });
    // The key captures every peer id/label/status and both revisions; `peers` itself is rebuilt each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const refresh = useCallback(() => setLocalRevision((value) => value + 1), []);
  return { byHost, refresh };
}

/**
 * Sends one action contract to another host through workspace metadata and waits for its answer.
 * The owning host's plugin server validates the method and input and runs its local handler.
 */
export async function invokeHostAction<I extends ZodType, O extends ZodType>(
  via: HostVia,
  contract: PluginRpcContract<I, O>,
  rawInput: unknown,
  getClient: (serverId: string) => PaseoApi = getPaseoClient,
): Promise<ZodOutput<O>> {
  if (!via.workspaceId) throw new Error(`${via.label}: this action needs a workspace`);
  const input = await contract.input.parseAsync(rawInput);
  const opId = operationId();
  const commandKey = `${HOST_BRIDGE_COMMAND_PREFIX}${opId}`;
  const resultKey = `${HOST_BRIDGE_RESULT_PREFIX}${opId}`;
  let handle: ReturnType<PaseoApi["workspaces"]["ref"]>;
  try {
    const api = getClient(via.serverId);
    handle = api.workspaces.ref(via.workspaceId);
    await handle.setMetadata({
      [commandKey]: JSON.parse(JSON.stringify({
        v: HOST_BRIDGE_VERSION,
        id: opId,
        source: "paseo-playbooks",
        method: contract.name,
        input,
        requestedAt: new Date().toISOString(),
      })),
    });
  } catch (error) {
    throw new Error(`Could not reach ${via.label}: ${errorText(error)}`);
  }
  const cleanup = (key: string) => {
    try {
      void handle.setMetadata({ [key]: null }).catch(() => undefined);
    } catch {
      // The host went away, or the connection was replaced: nothing to clean up.
    }
  };
  // Poll the owning workspace for the result key. A workspace_refresh is heavier than ideal; a
  // future version can resolve from the peer subscription this screen already holds instead.
  const deadline = Date.now() + HOST_BRIDGE_COMMAND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await delay(COMMAND_POLL_MS);
    let current: Awaited<ReturnType<ReturnType<PaseoApi["workspaces"]["ref"]>["refresh"]>>;
    try {
      current = await handle.refresh();
    } catch {
      continue;
    }
    const raw = current?.metadata?.[resultKey];
    if (raw == null) continue;
    const parsed = HostBridgeResultSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`${via.label}: invalid answer to ${contract.name}`);
    cleanup(resultKey);
    if (!parsed.data.ok) throw new Error(parsed.data.error || `${via.label} refused ${contract.name}`);
    return (await contract.output.parseAsync(parsed.data.output)) as ZodOutput<O>;
  }
  cleanup(commandKey);
  throw new Error(`${via.label} did not answer ${contract.name} in time`);
}

/** `useRpc`, but an input tagged with another host's `HostVia` goes through the metadata bridge. */
export function useHostedRpc<I extends ZodType, O extends ZodType>(contract: PluginRpcContract<I, O>) {
  const local = useRpc(contract);
  return useCallback(
    async (input: Parameters<typeof local>[0], via?: HostVia): Promise<ZodOutput<O>> => {
      if (!via) return local(input);
      return invokeHostAction(via, contract, input);
    },
    [local, contract],
  );
}
