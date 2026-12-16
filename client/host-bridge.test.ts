import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { archiveRunRpc } from "../shared/contracts";
import { HOST_BRIDGE_COMMAND_PREFIX, HOST_BRIDGE_RESULT_PREFIX, HOST_BRIDGE_SNAPSHOT_KEY } from "../shared/host-bridge";
import { summarizeRun, type Playbook, type Run, type RunSummary } from "../shared/types";
import { newRun } from "../server/engine";
import { loadPlaybooks } from "../server/loader";
import { invokeHostAction, watchPeerHostOverviews, type PeerHostSummary, type PeerHostState } from "./host-bridge";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
let playbook: Playbook;

beforeAll(async () => {
  const result = await loadPlaybooks(EXAMPLES);
  playbook = result.entries.find((entry) => entry.id === "pr")!.playbook!;
});

function summary(id: string, workspaceId: string): RunSummary {
  const run: Run = newRun({ id, playbook, workspaceId, workspaceDir: `/tmp/${workspaceId}`, projectId: "proj", branch: null, managerAgentId: "manager", inputs: { request: `Run ${id}` }, now: "2026-11-10T09:00:00.000Z" });
  return summarizeRun(run);
}

function snapshotMetadata(id: string, workspaceId: string): Record<string, unknown> {
  return { [HOST_BRIDGE_SNAPSHOT_KEY]: { v: 1, updatedAt: "2026-11-10T10:00:00.000Z", runs: [summary(id, workspaceId)], launches: [] } };
}

type Handlers = {
  snapshot(page: { entries: Array<{ id: string; name?: string | null; title?: string | null; projectId?: string | null; projectDisplayName?: string | null; metadata?: Record<string, unknown> }>; pageInfo: { hasMore?: boolean; nextCursor?: string | null } }): void;
  update(message: { type: string; payload: { kind: string; workspace?: { id: string; metadata?: Record<string, unknown> }; id?: string } }): void;
};

function watchSetup(peers: PeerHostSummary[]) {
  const apis = new Map<string, { workspaces: { list: ReturnType<typeof vi.fn>; ref: ReturnType<typeof vi.fn> } }>();
  const handlers = new Map<string, Handlers>();
  for (const peer of peers) {
    let captured!: Handlers;
    const release = vi.fn(() => Promise.resolve());
    const list = vi.fn(async () => ({
      subscription: { subscribe: (h: Handlers) => ((captured = h), () => undefined), release },
      entries: [],
      pageInfo: { hasMore: false },
    }));
    apis.set(peer.serverId, { workspaces: { list, ref: vi.fn(() => ({})) } });
    handlers.set(peer.serverId, {
      snapshot: (page) => captured.snapshot(page),
      update: (message) => captured.update(message),
    });
  }
  const getClient = vi.fn((serverId: string) => {
    const api = apis.get(serverId);
    if (!api) throw new Error(`no api for ${serverId}`);
    return api;
  });
  const update = vi.fn();
  const stop = watchPeerHostOverviews(peers, getClient as never, update as never);
  return { getClient, update, stop, handlers, apis };
}

const upsert = (id: string, metadata?: Record<string, unknown>) => ({ type: "workspace_update", payload: { kind: "upsert", workspace: { id, metadata } } });

describe("watchPeerHostOverviews", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reads a peer's snapshot from its workspace list, tagged with the host", async () => {
    const { update, handlers, stop } = watchSetup([{ serverId: "lab", label: "Homelab", status: "online" }]);
    await vi.advanceTimersByTimeAsync(0);
    handlers.get("lab")!.snapshot({ entries: [{ id: "ws1", name: "ws1-name", title: "ws1", projectId: "proj", projectDisplayName: "Repo", metadata: snapshotMetadata("run_a", "ws1") }], pageInfo: { hasMore: false } });
    await vi.advanceTimersByTimeAsync(200);
    const published = update.mock.calls.find(([, , , patch]) => (patch as Partial<PeerHostState>).runs !== undefined);
    expect(published).toBeTruthy();
    const [, label, online, patch] = published!;
    expect(label).toBe("Homelab");
    expect(online).toBe(true);
    expect((patch as Partial<PeerHostState>).runs?.map((run) => run.id)).toEqual(["run_a"]);
    expect((patch as Partial<PeerHostState>).workspaces).toEqual([{ id: "ws1", label: "ws1", projectId: "proj", projectLabel: "Repo" }]);
    stop();
  });

  it("collapses a burst of workspace upserts into one publish", async () => {
    const { update, handlers, stop } = watchSetup([{ serverId: "lab", label: "Homelab", status: "online" }]);
    await vi.advanceTimersByTimeAsync(0);
    for (let n = 0; n < 10; n += 1) handlers.get("lab")!.update(upsert(`w${n}`));
    update.mockClear();
    await vi.advanceTimersByTimeAsync(200);
    const publishes = update.mock.calls.filter(([, , , patch]) => (patch as Partial<PeerHostState>).runs !== undefined);
    expect(publishes).toHaveLength(1);
    stop();
  });

  it("reports an offline peer once and never asks for its client", async () => {
    const getClient = vi.fn();
    const update = vi.fn();
    const stop = watchPeerHostOverviews([{ serverId: "off", label: "Offline", status: "offline" }], getClient as never, update as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(getClient).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith("off", "Offline", false, { loading: false });
    stop();
  });

  it("reports an error when the peer client cannot be borrowed", async () => {
    const getClient = vi.fn(() => {
      throw new Error("host disconnected");
    });
    const update = vi.fn();
    const stop = watchPeerHostOverviews([{ serverId: "lab", label: "Homelab", status: "online" }], getClient as never, update as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(update).toHaveBeenCalledWith("lab", "Homelab", false, { loading: false, error: "host disconnected" });
    stop();
  });

  it("releases the subscription when stopped", async () => {
    const { apis, stop } = watchSetup([{ serverId: "lab", label: "Homelab", status: "online" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(apis.get("lab")!.workspaces.list).toHaveBeenCalledWith({ filter: { includeBackground: true }, subscribe: {} });
    stop();
  });
});

describe("invokeHostAction", () => {
  const via = (serverId: string, workspaceId: string | null): Parameters<typeof invokeHostAction>[0] =>
    ({ serverId, label: "Homelab", online: true, workspaceId });

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A host whose workspace handle records metadata writes and answers with whatever the test puts in `metadata`. */
  function fakeOwner() {
    const metadata: Record<string, unknown> = {};
    const writes: Array<Record<string, unknown>> = [];
    const handle = {
      setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
        writes.push(patch);
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) delete metadata[key];
          else metadata[key] = value;
        }
      }),
      refresh: vi.fn(async () => ({ metadata: { ...metadata } })),
    };
    const api = { workspaces: { ref: vi.fn(() => handle) } };
    return { api, handle, metadata, writes };
  }

  it("writes a command and answers with the owner's result", async () => {
    const { api, handle, metadata, writes } = fakeOwner();
    const promise = invokeHostAction(via("lab", "ws1"), archiveRunRpc, { runId: "run_a" }, () => api as never);
    await vi.advanceTimersByTimeAsync(0);
    const commandKey = Object.keys(writes[0]!)[0]!;
    const resultKey = commandKey.replace(HOST_BRIDGE_COMMAND_PREFIX, HOST_BRIDGE_RESULT_PREFIX);
    metadata[resultKey] = { v: 1, ok: true, output: { archivedAt: "2026-11-10T11:00:00.000Z" }, at: new Date().toISOString() };
    await vi.advanceTimersByTimeAsync(300);
    await expect(promise).resolves.toEqual({ archivedAt: "2026-11-10T11:00:00.000Z" });
    expect(handle.setMetadata).toHaveBeenCalled();
    expect(Object.keys(writes[0]!)[0]).toMatch(new RegExp(`^${HOST_BRIDGE_COMMAND_PREFIX.replace(".", "\\.")}`));
    expect(metadata[resultKey]).toBeUndefined();
  });

  it("throws the owner's error from a failed result", async () => {
    const { api, metadata, writes } = fakeOwner();
    const promise = invokeHostAction(via("lab", "ws1"), archiveRunRpc, { runId: "run_a" }, () => api as never);
    const rejection = expect(promise).rejects.toThrow("already decided");
    await vi.advanceTimersByTimeAsync(0);
    const resultKey = Object.keys(writes[0]!)[0]!.replace(HOST_BRIDGE_COMMAND_PREFIX, HOST_BRIDGE_RESULT_PREFIX);
    metadata[resultKey] = { v: 1, ok: false, error: "already decided", at: new Date().toISOString() };
    await vi.advanceTimersByTimeAsync(300);
    await rejection;
  });

  it("refuses an action without a workspace", async () => {
    const promise = invokeHostAction(via("lab", null), archiveRunRpc, { runId: "run_a" }, vi.fn() as never);
    const rejection = expect(promise).rejects.toThrow("needs a workspace");
    await rejection;
  });

  it("cleans up the command and throws when the owner never answers", async () => {
    const { api, handle } = fakeOwner();
    const promise = invokeHostAction(via("lab", "ws1"), archiveRunRpc, { runId: "run_a" }, () => api as never);
    const rejection = expect(promise).rejects.toThrow("did not answer");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(21_000);
    await rejection;
    const cleanup = handle.setMetadata.mock.calls.find(([patch]) => Object.keys(patch as Record<string, unknown>).some((key) => key.startsWith(HOST_BRIDGE_COMMAND_PREFIX) && (patch as Record<string, unknown>)[key] === null));
    expect(cleanup).toBeTruthy();
  });

  it("wraps a client that cannot be reached", async () => {
    const getClient = vi.fn(() => {
      throw new Error("offline");
    });
    const promise = invokeHostAction(via("lab", "ws1"), archiveRunRpc, { runId: "run_a" }, getClient as never);
    const rejection = expect(promise).rejects.toThrow("Could not reach Homelab: offline");
    await rejection;
  });
});
