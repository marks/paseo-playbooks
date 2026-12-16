import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { HOST_BRIDGE_SNAPSHOT_KEY } from "../shared/host-bridge";
import { summarizeRun, type Playbook, type Run, type RunSummary } from "../shared/types";
import { newRun } from "../server/engine";
import { loadPlaybooks } from "../server/loader";
import { hostKey, hostOf, peerOverviewFromWorkspaces, viaOfLaunch, viaOfRun, withHost, type HostRef, type PeerWorkspace } from "./peer-snapshot";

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

const host: HostRef = { serverId: "lab", label: "Homelab", online: true };

function workspace(id: string, metadata: Record<string, unknown> = {}): PeerWorkspace {
  return { id, name: `${id}-name`, title: `${id} title`, projectId: "proj", projectDisplayName: "Repo", metadata };
}

describe("peer playbooks snapshots", () => {
  it("reads runs, launches and workspace names from native workspace metadata and tags them with the host", () => {
    const snapshot = {
      v: 1,
      updatedAt: "2026-11-10T10:00:00.000Z",
      runs: [summary("run_a", "ws1")],
      launches: [{ runId: "run_b", playbook: "PR", projectId: "proj", workspaceId: "ws1", managerAgentId: null, waiting: false, error: null, dismissible: true }],
    };
    const overview = peerOverviewFromWorkspaces([
      workspace("ws1", { [HOST_BRIDGE_SNAPSHOT_KEY]: snapshot }),
      workspace("ws2", { [HOST_BRIDGE_SNAPSHOT_KEY]: { ...snapshot, updatedAt: "2026-11-10T10:01:00.000Z" } }),
    ], host);
    expect(overview.runs.map((run) => run.id)).toEqual(["run_a"]);
    expect(hostOf(overview.runs[0])).toEqual(host);
    expect(overview.launches.map((launch) => launch.runId)).toEqual(["run_b"]);
    expect(hostOf(overview.launches[0])).toEqual(host);
    expect(overview.workspaces.map((workspace) => [workspace.id, workspace.label, workspace.projectLabel])).toEqual([
      ["ws1", "ws1 title", "Repo"],
      ["ws2", "ws2 title", "Repo"],
    ]);
    expect(overview.updatedAt).toBe("2026-11-10T10:01:00.000Z");
  });

  it("ignores snapshots with an unknown version or invalid shape", () => {
    const overview = peerOverviewFromWorkspaces([
      workspace("ws1", { [HOST_BRIDGE_SNAPSHOT_KEY]: { v: 2, runs: [] } }),
      workspace("ws2", { [HOST_BRIDGE_SNAPSHOT_KEY]: "garbage" }),
    ], host);
    expect(overview.runs).toEqual([]);
    expect(overview.launches).toEqual([]);
  });

  it("routes actions only for remote hosts and carries the run or launch workspace", () => {
    const remoteRun = withHost(summary("run_a", "ws1"), host);
    expect(viaOfRun(remoteRun)).toEqual({ ...host, workspaceId: "ws1" });
    const launch = withHost({ runId: "run_b", playbook: "PR", projectId: "proj", workspaceId: null, managerAgentId: null, waiting: false, error: null, dismissible: true, blockers: [] }, host);
    expect(viaOfLaunch(launch)).toEqual({ ...host, workspaceId: null });
    const local: HostRef = { serverId: null, label: "Local", online: true };
    const localRun = withHost(summary("run_a", "ws1"), local);
    expect(viaOfRun(localRun)).toBeUndefined();
    expect(hostKey(remoteRun)).toBe("lab:run_a");
    expect(hostKey(localRun)).toBe("local:run_a");
  });
});
