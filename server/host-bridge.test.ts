import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { HOST_BRIDGE_COMMAND_PREFIX, HOST_BRIDGE_RESULT_PREFIX, HOST_BRIDGE_SNAPSHOT_KEY, HostBridgeResultSchema, HostBridgeSnapshotSchema, type HostBridgeCommand, type HostBridgeLaunchInput } from "../shared/host-bridge";
import { summarizeRun, type Playbook, type Run, type RunStatus, type RunSummary } from "../shared/types";
import { newRun } from "./engine";
import { loadPlaybooks } from "./loader";
import { HostBridge, isPublishedRun } from "./host-bridge";

const EXAMPLES = path.resolve(__dirname, "..", "examples");
let playbook: Playbook;

beforeAll(async () => {
  const result = await loadPlaybooks(EXAMPLES);
  playbook = result.entries.find((entry) => entry.id === "pr")!.playbook!;
});

function summary(id: string, workspaceId: string, status: RunStatus): RunSummary {
  const run: Run = newRun({ id, playbook, workspaceId, workspaceDir: `/tmp/${workspaceId}`, projectId: "proj", branch: null, managerAgentId: "manager", inputs: { request: `Run ${id}` }, now: "2026-11-10T09:00:00.000Z" });
  run.status = status;
  return summarizeRun(run);
}

function launch(runId: string, workspaceId: string | null = "ws1"): HostBridgeLaunchInput {
  return { runId, playbook: "PR", projectId: "proj", workspaceId, managerAgentId: null, waiting: false, error: null, dismissible: true };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakePaseo(initial: Record<string, Record<string, unknown>> = {}) {
  const metadata = new Map<string, Record<string, unknown>>(Object.entries(initial).map(([id, value]) => [id, { ...value }]));
  const writes: Array<{ workspaceId: string; patch: Record<string, unknown> }> = [];
  let observer: { snapshot?: (page: unknown) => void; update?: (message: unknown) => void } | null = null;
  const workspaceOf = (id: string) => ({ id, metadata: metadata.get(id) ?? {} });
  const subscription = {
    subscribe(next: typeof observer) {
      observer = next;
      return () => { observer = null; };
    },
    release: async () => undefined,
    ready: Promise.resolve(),
  };
  const paseo = {
    workspaces: {
      ref: (workspaceId: string) => ({
        setMetadata: async (patch: Record<string, unknown>) => {
          writes.push({ workspaceId, patch });
          const next = { ...(metadata.get(workspaceId) ?? {}) };
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete next[key];
            else next[key] = value;
          }
          metadata.set(workspaceId, next);
        },
      }),
      list: async (options?: { subscribe?: unknown }) => {
        if (options?.subscribe) return { subscription, entries: [...metadata.keys()].map(workspaceOf), pageInfo: { hasMore: false } };
        return { subscription, entries: [], pageInfo: { hasMore: false } };
      },
    },
  };
  return {
    paseo: paseo as never,
    metadata,
    writes,
    emit(workspace: { id: string; metadata?: Record<string, unknown> }) {
      observer?.update?.({ type: "workspace_update", payload: { kind: "upsert", workspace } });
    },
    snapshot(entries: Array<{ id: string; metadata?: Record<string, unknown> }>) {
      observer?.snapshot?.({ entries, pageInfo: { hasMore: false } });
    },
  };
}

describe("host bridge publisher", () => {
  it("publishes non-done runs and launches to the run's workspace and clears them when nothing is left", async () => {
    const fake = fakePaseo();
    let current = { runs: [summary("run_a", "ws1", "waiting_gate"), summary("run_done", "ws1", "completed")], launches: [launch("run_b")] };
    const bridge = new HostBridge({ snapshot: async () => current, invoke: async () => undefined });
    bridge.attach(fake.paseo);
    await bridge.publish();
    const snapshot = HostBridgeSnapshotSchema.parse(fake.metadata.get("ws1")?.[HOST_BRIDGE_SNAPSHOT_KEY]);
    expect(snapshot.runs.map((run) => run.id)).toEqual(["run_a"]);
    expect(snapshot.launches.map((item) => item.runId)).toEqual(["run_b"]);
    expect(isPublishedRun(summary("run_done", "ws1", "completed"))).toBe(false);

    current = { runs: [summary("run_done", "ws1", "completed")], launches: [] };
    await bridge.publish();
    expect(fake.metadata.get("ws1")?.[HOST_BRIDGE_SNAPSHOT_KEY]).toBeUndefined();
    await bridge.dispose();
  });

  it("does not rewrite a workspace snapshot whose data did not change", async () => {
    const fake = fakePaseo();
    const bridge = new HostBridge({ snapshot: async () => ({ runs: [summary("run_a", "ws1", "running")], launches: [] }), invoke: async () => undefined });
    bridge.attach(fake.paseo);
    await bridge.publish();
    const writes = fake.writes.filter((write) => HOST_BRIDGE_SNAPSHOT_KEY in write.patch).length;
    await bridge.publish();
    expect(fake.writes.filter((write) => HOST_BRIDGE_SNAPSHOT_KEY in write.patch)).toHaveLength(writes);
    await bridge.dispose();
  });
});

describe("host bridge commands", () => {
  async function bridgeWithCommand(command: unknown, method = "gates.decide", requestedAt = new Date().toISOString()) {
    const commandKey = `${HOST_BRIDGE_COMMAND_PREFIX}op1`;
    const fake = fakePaseo({ ws1: { [commandKey]: command ?? { v: 1, id: "op1", source: "paseo-playbooks", method, input: { runId: "run_a" }, requestedAt } } });
    const invoke = vi.fn(async () => ({ alreadyDecided: false, decision: "approved" }));
    const bridge = new HostBridge({ snapshot: async () => ({ runs: [], launches: [] }), invoke });
    bridge.attach(fake.paseo);
    await flush();
    fake.snapshot([{ id: "ws1", metadata: fake.metadata.get("ws1") }]);
    await flush();
    await flush();
    return { fake, invoke, bridge, commandKey };
  }

  it("runs a whitelisted action locally and writes the result while removing the command", async () => {
    const { fake, invoke, bridge, commandKey } = await bridgeWithCommand(null, "gates.decide");
    expect(invoke).toHaveBeenCalledWith("gates.decide", { runId: "run_a" }, fake.paseo);
    const metadata = fake.metadata.get("ws1")!;
    expect(metadata[commandKey]).toBeUndefined();
    const result = HostBridgeResultSchema.parse(metadata[`${HOST_BRIDGE_RESULT_PREFIX}op1`]);
    expect(result).toMatchObject({ ok: true, output: { alreadyDecided: false, decision: "approved" } });
    await bridge.dispose();
  });

  it("refuses actions outside the whitelist", async () => {
    const { fake, invoke, bridge } = await bridgeWithCommand(null, "runs.start");
    expect(invoke).not.toHaveBeenCalled();
    const result = HostBridgeResultSchema.parse(fake.metadata.get("ws1")![`${HOST_BRIDGE_RESULT_PREFIX}op1`]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not allowed");
    await bridge.dispose();
  });

  it("expires old commands without running them", async () => {
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    const { fake, invoke, bridge } = await bridgeWithCommand(null, "gates.decide", old);
    expect(invoke).not.toHaveBeenCalled();
    const result = HostBridgeResultSchema.parse(fake.metadata.get("ws1")![`${HOST_BRIDGE_RESULT_PREFIX}op1`]);
    expect(result).toMatchObject({ ok: false, error: "command expired" });
    await bridge.dispose();
  });

  it("ignores a command whose source is not the Playbooks plugin", async () => {
    const fake = fakePaseo({ ws1: { [`${HOST_BRIDGE_COMMAND_PREFIX}op1`]: { v: 1, id: "op1", source: "other-plugin", method: "gates.decide", input: {}, requestedAt: new Date().toISOString() } } });
    const invoke = vi.fn(async () => undefined);
    const bridge = new HostBridge({ snapshot: async () => ({ runs: [], launches: [] }), invoke });
    bridge.attach(fake.paseo);
    await flush();
    fake.snapshot([{ id: "ws1", metadata: fake.metadata.get("ws1") }]);
    await flush();
    expect(invoke).not.toHaveBeenCalled();
    expect(fake.metadata.get("ws1")![`${HOST_BRIDGE_COMMAND_PREFIX}op1`]).toBeUndefined();
    await bridge.dispose();
  });

  it("runs one command id only once within the TTL, even if the update repeats", async () => {
    const key = `${HOST_BRIDGE_COMMAND_PREFIX}op1`;
    const command = { v: 1, id: "op1", source: "paseo-playbooks", method: "gates.decide", input: { runId: "run_a" }, requestedAt: new Date().toISOString() };
    const fake = fakePaseo({ ws1: { [key]: command } });
    const invoke = vi.fn(async () => ({ decision: "approved" }));
    const bridge = new HostBridge({ snapshot: async () => ({ runs: [], launches: [] }), invoke });
    bridge.attach(fake.paseo);
    await flush();
    const workspace = () => ({ id: "ws1", metadata: { ...fake.metadata.get("ws1") } });
    fake.snapshot([workspace()]);
    await flush();
    await flush();
    fake.emit(workspace());
    await flush();
    expect(invoke).toHaveBeenCalledTimes(1);
    await bridge.dispose();
  });

  it("keeps a command's error in its result", async () => {
    const fake = fakePaseo({ ws1: { [`${HOST_BRIDGE_COMMAND_PREFIX}op1`]: { v: 1, id: "op1", source: "paseo-playbooks", method: "gates.decide", input: {}, requestedAt: new Date().toISOString() } as HostBridgeCommand } });
    const invoke = vi.fn(async () => { throw new Error("gate already decided"); });
    const bridge = new HostBridge({ snapshot: async () => ({ runs: [], launches: [] }), invoke });
    bridge.attach(fake.paseo);
    await flush();
    fake.snapshot([{ id: "ws1", metadata: fake.metadata.get("ws1") }]);
    await flush();
    await flush();
    const result = HostBridgeResultSchema.parse(fake.metadata.get("ws1")![`${HOST_BRIDGE_RESULT_PREFIX}op1`]);
    expect(result).toMatchObject({ ok: false, error: "gate already decided" });
    await bridge.dispose();
  });
});
