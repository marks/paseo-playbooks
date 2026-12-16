import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  HOST_BRIDGE_SNAPSHOT_KEY,
  HostBridgeSnapshotSchema,
  type HostBridgeLaunchInput,
  type HostBridgeSnapshot,
} from "../shared/host-bridge";
import type { RunSummary } from "../shared/types";
import { isActive } from "../shared/types";

/** The daemon API handed to plugin handlers. */
type PaseoApi = PluginHandlerContext["paseo"];

export interface HostBridgeOptions {
  /** The host's current overview: non-archived runs (with their summaries) and pending launches. */
  snapshot(): Promise<{ runs: RunSummary[]; launches: HostBridgeLaunchInput[] }>;
  log?: (message: string, error?: unknown) => void;
  now?: () => string;
}

/**
 * The plugin-only host bridge (ADR 2026-12-16-multi-host-playbooks-view): publish this host's hot
 * Playbooks state into its own workspace metadata so another connected host can read it. Read-only:
 * nothing here runs or accepts commands, so a remote host can show this host's runs and gates but
 * never change them. The daemon API arrives with the first RPC or hook.
 */
export class HostBridge {
  private paseo: PaseoApi | null = null;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly now: () => string;
  private readonly written = new Map<string, string>();
  private readonly lastFailed = new Map<string, number>();
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private publishInterval: ReturnType<typeof setInterval> | null = null;
  private publishing = false;
  private publishAgain = false;
  private disposed = false;

  constructor(private readonly options: HostBridgeOptions) {
    this.log = options.log ?? ((message, error) => console.error(`[playbooks] ${message}:`, error));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Attach the daemon API (it arrives with the first RPC/hook) and start publishing. */
  attach(paseo: PaseoApi): void {
    if (this.disposed) return;
    if (this.paseo === paseo) return;
    this.paseo = paseo;
    this.requestPublish();
    if (!this.publishInterval) {
      this.publishInterval = setInterval(() => this.requestPublish(), PUBLISH_INTERVAL_MS);
      (this.publishInterval as unknown as { unref?: () => void }).unref?.();
    }
  }

  /** Debounced publish after a local run/gate/launch change. */
  requestPublish(): void {
    if (this.disposed || !this.paseo) return;
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      void this.publish();
    }, PUBLISH_DEBOUNCE_MS);
    (this.publishTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** Writes the current snapshots for changed workspaces and clears ones that no longer have state. */
  async publish(): Promise<void> {
    const paseo = this.paseo;
    if (this.disposed || !paseo) return;
    if (this.publishing) {
      this.publishAgain = true;
      return;
    }
    this.publishing = true;
    try {
      const { runs, launches } = await this.options.snapshot();
      if (this.disposed || this.paseo !== paseo) return;
      const published = runs.filter(isPublishedRun);
      const groups = new Map<string, RunSummary[]>();
      for (const run of published) {
        if (!run.workspaceId) continue;
        const list = groups.get(run.workspaceId) ?? [];
        list.push(run);
        groups.set(run.workspaceId, list);
      }
      // Launches with no run yet have no workspace of their own; they ride along every published
      // workspace snapshot and are deduplicated by the client. With no run workspace at all, a
      // launch that names one gets a workspace-only snapshot so it is not lost. A launch with no
      // workspace and no run on the host has no metadata anchor, so it is not published (rare).
      if (groups.size === 0 && launches.length > 0) {
        const anchor = launches.find((launch) => launch.workspaceId)?.workspaceId;
        if (anchor) groups.set(anchor, []);
      }
      const desired = new Map<string, string>();
      const bodies = new Map<string, { v: 1; runs: RunSummary[]; launches: HostBridgeLaunchInput[] }>();
      for (const [workspaceId, workspaceRuns] of groups) {
        const body = { v: 1 as const, runs: workspaceRuns, launches };
        bodies.set(workspaceId, body);
        desired.set(workspaceId, JSON.stringify(body));
      }
      // Write changed workspace snapshots; remove keys of workspaces no longer listed.
      for (const [workspaceId, data] of desired) {
        if (this.written.get(workspaceId) === data) continue;
        const body = bodies.get(workspaceId)!;
        const payload: HostBridgeSnapshot = HostBridgeSnapshotSchema.parse({ ...body, updatedAt: this.now() });
        const ok = await this.write(paseo, workspaceId, { [HOST_BRIDGE_SNAPSHOT_KEY]: payload });
        if (ok) {
          this.written.set(workspaceId, data);
          this.lastFailed.delete(workspaceId);
        } else {
          this.written.delete(workspaceId);
        }
      }
      for (const workspaceId of [...this.written.keys()]) {
        if (desired.has(workspaceId)) continue;
        const ok = await this.write(paseo, workspaceId, { [HOST_BRIDGE_SNAPSHOT_KEY]: null });
        if (ok) this.written.delete(workspaceId);
      }
    } catch (error) {
      this.log("host bridge publish failed", error);
    } finally {
      this.publishing = false;
      if (this.publishAgain) {
        this.publishAgain = false;
        this.requestPublish();
      }
    }
  }

  private async write(paseo: PaseoApi, workspaceId: string, patch: Record<string, unknown>): Promise<boolean> {
    try {
      // Plugin workspace metadata only accepts JSON values.
      const wire = JSON.parse(JSON.stringify(patch)) as Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["setMetadata"]>[0];
      await paseo.workspaces.ref(workspaceId).setMetadata(wire);
      return true;
    } catch (error) {
      const last = this.lastFailed.get(workspaceId) ?? 0;
      if (Date.now() - last > LOG_THROTTLE_MS) {
        this.lastFailed.set(workspaceId, Date.now());
        this.log(`host bridge could not update workspace ${workspaceId} metadata`, error);
      }
      return false;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
    if (this.publishInterval) clearInterval(this.publishInterval);
    this.publishInterval = null;
    const paseo = this.paseo;
    const written = [...this.written.keys()];
    this.written.clear();
    if (paseo) {
      await Promise.allSettled(written.map((workspaceId) => paseo.workspaces.ref(workspaceId).setMetadata({ [HOST_BRIDGE_SNAPSHOT_KEY]: null })));
    }
  }
}

const PUBLISH_DEBOUNCE_MS = 350;
// Run changes publish on demand; the interval only catches launch transitions the store never sees.
const PUBLISH_INTERVAL_MS = 30_000;
const LOG_THROTTLE_MS = 60_000;

/** True if the run is still shown in the multi-host Runs view (it is not a finished run). */
export function isPublishedRun(run: RunSummary): boolean {
  return !(run.status === "completed" && !isActive(run));
}
