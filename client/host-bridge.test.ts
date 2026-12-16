import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HOST_BRIDGE_SNAPSHOT_KEY } from "../shared/host-bridge";
import { summarizeRun, type Playbook, type Run, type RunSummary } from "../shared/types";
import { newRun } from "../server/engine";
import { loadPlaybooks } from "../server/loader";
import { watchPeerHostOverviews, type PeerHostState } from "./host-bridge";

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

/** A peer host whose workspace list can be driven by the test, like `watchAgents`'s fake. */
function watchSetup(peers: Array<{ serverId: string; label: string; status: string }>) {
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
