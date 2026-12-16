import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { HOST_BRIDGE_SNAPSHOT_KEY, HostBridgeSnapshotSchema, type HostBridgeLaunchInput } from "../shared/host-bridge";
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

/** A Paseo API whose workspace metadata is an in-memory record the test inspects. */
function fakePaseo(initial: Record<string, Record<string, unknown>> = {}) {
  const metadata = new Map<string, Record<string, unknown>>(Object.entries(initial).map(([id, value]) => [id, { ...value }]));
  const writes: Array<{ workspaceId: string; patch: Record<string, unknown> }> = [];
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
    },
  };
  return { paseo: paseo as never, metadata, writes };
}

describe("host bridge publisher", () => {
  it("publishes non-done runs and launches to the run's workspace and clears them when nothing is left", async () => {
    const fake = fakePaseo();
    let current = { runs: [summary("run_a", "ws1", "waiting_gate"), summary("run_done", "ws1", "completed")], launches: [launch("run_b")] };
    const bridge = new HostBridge({ snapshot: async () => current });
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
    const bridge = new HostBridge({ snapshot: async () => ({ runs: [summary("run_a", "ws1", "running")], launches: [] }) });
    bridge.attach(fake.paseo);
    await bridge.publish();
    const writes = fake.writes.filter((write) => HOST_BRIDGE_SNAPSHOT_KEY in write.patch).length;
    await bridge.publish();
    expect(fake.writes.filter((write) => HOST_BRIDGE_SNAPSHOT_KEY in write.patch)).toHaveLength(writes);
    await bridge.dispose();
  });
});
