import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  HOST_BRIDGE_ACTIONS,
  HOST_BRIDGE_COMMAND_PREFIX,
  HOST_BRIDGE_COMMAND_TTL_MS,
  HOST_BRIDGE_RESULT_PREFIX,
  HOST_BRIDGE_RESULT_TTL_MS,
  HOST_BRIDGE_SNAPSHOT_KEY,
  HOST_BRIDGE_VERSION,
  HostBridgeCommandSchema,
  HostBridgeResultSchema,
  HostBridgeSnapshotSchema,
  type HostBridgeLaunchInput,
  type HostBridgeSnapshot,
} from "../shared/host-bridge";
import type { RunSummary } from "../shared/types";
import { isActive } from "../shared/types";

/** The daemon API handed to plugin handlers. */
type PaseoApi = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];

export interface HostBridgeOptions {
  /** The host's current overview: non-archived runs (with their summaries) and pending launches. */
  snapshot(): Promise<{ runs: RunSummary[]; launches: HostBridgeLaunchInput[] }>;
  /** Runs one whitelisted action locally on this host. */
  invoke(method: string, input: unknown, paseo: PaseoApi): Promise<unknown>;
  log?: (message: string, error?: unknown) => void;
  now?: () => string;
}

/**
 * The plugin-only host bridge (ADR 2026-12-16-multi-host-playbooks-view): publish this host's hot
 * Playbooks state into its own workspace metadata, and run whitelisted run/gate commands that other
 * connected hosts write back into that metadata. The daemon API arrives with the first RPC or hook.
 */

const PUBLISH_DEBOUNCE_MS = 350;
// Run changes publish on demand; the interval only catches launch transitions the store never sees.
const PUBLISH_INTERVAL_MS = 30_000;
const LOG_THROTTLE_MS = 60_000;

/** True if the run is still shown in the multi-host Runs view (it is not a finished run). */
export function isPublishedRun(run: RunSummary): boolean {
  return !(run.status === "completed" && !isActive(run));
}

/**
 * Publishes this host's compact hot state into plugin-owned workspace metadata and consumes
 * run/gate commands other connected hosts write into that metadata. No Paseo API changes: only
 * native workspace metadata reads/writes that a plugin already has.
 */
export class HostBridge {
  private paseo: PaseoApi | null = null;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly now: () => string;
  private readonly written = new Map<string, string>();
  private readonly lastFailed = new Map<string, number>();
  private readonly processed = new Map<string, number>();
  private readonly processing = new Set<string>();
  private readonly knownWorkspaces = new Set<string>();
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private publishInterval: ReturnType<typeof setInterval> | null = null;
  private publishing = false;
  private publishAgain = false;
  private disposed = false;
  private commandAbort: AbortController | null = null;
  private releaseCommands: (() => void) | null = null;

  constructor(private readonly options: HostBridgeOptions) {
    this.log = options.log ?? ((message, error) => console.error(`[playbooks] ${message}:`, error));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** Attach the daemon API (it arrives with the first RPC/hook) and start publishing/consuming. */
  attach(paseo: PaseoApi): void {
    if (this.disposed) return;
    if (this.paseo === paseo) return;
    this.detachCommands();
    this.paseo = paseo;
    this.attachCommands(paseo);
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
      // launch that names one (or any known workspace) gets a workspace-only snapshot so it is not lost.
      if (groups.size === 0 && launches.length > 0) {
        const anchor = launches.find((launch) => launch.workspaceId)?.workspaceId ?? this.knownWorkspaces.values().next().value;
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

  // ---------------------------------------------------------------- commands

  private attachCommands(paseo: PaseoApi): void {
    const abort = new AbortController();
    this.commandAbort = abort;
    void paseo.workspaces
      .list({ filter: { includeBackground: true }, subscribe: {} })
      .then(({ subscription, entries }) => {
        if (abort.signal.aborted) return void subscription.release();
        const process = (workspace: Workspace) => {
          this.knownWorkspaces.add(workspace.id);
          this.processWorkspace(workspace, paseo);
        };
        for (const workspace of entries) process(workspace);
        const readRest = async (cursor: string | null | undefined) => {
          let next = cursor;
          while (next && !abort.signal.aborted) {
            const page = await paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 200, cursor: next } });
            if (abort.signal.aborted) return;
            for (const workspace of page.entries) process(workspace);
            next = page.pageInfo?.hasMore ? page.pageInfo.nextCursor : null;
          }
        };
        const stop = subscription.subscribe({
          snapshot: (page) => {
            if (abort.signal.aborted) return;
            for (const workspace of page.entries) process(workspace);
            if (page.pageInfo?.hasMore) void readRest(page.pageInfo.nextCursor).catch((error) => this.log("host bridge workspace scan failed", error));
          },
          update: (message) => {
            if (abort.signal.aborted || message.type !== "workspace_update") return;
            const update = message.payload;
            if (update.kind === "upsert") process(update.workspace);
            else if (update.kind === "remove") this.knownWorkspaces.delete(update.id);
          },
          error: (error) => {
            if (!abort.signal.aborted) this.log("host bridge workspace subscription failed", error);
          },
        });
        this.releaseCommands = () => {
          stop();
          void subscription.release().catch(() => undefined);
        };
        abort.signal.addEventListener("abort", () => {
          this.releaseCommands?.();
          this.releaseCommands = null;
        });
        return undefined;
      })
      .catch((error) => {
        if (!abort.signal.aborted) this.log("host bridge workspace observation failed", error);
      });
  }

  private detachCommands(): void {
    this.commandAbort?.abort();
    this.commandAbort = null;
    this.releaseCommands?.();
    this.releaseCommands = null;
  }

  private processWorkspace(workspace: Workspace, paseo: PaseoApi): void {
    const metadata = workspace.metadata;
    if (!metadata) return;
    const now = Date.now();
    for (const [key, raw] of Object.entries(metadata)) {
      if (key.startsWith(HOST_BRIDGE_RESULT_PREFIX)) {
        const parsed = HostBridgeResultSchema.safeParse(raw);
        const at = parsed.success ? parsed.data.at : undefined;
        if (at && now - Date.parse(at) > HOST_BRIDGE_RESULT_TTL_MS) void this.write(paseo, workspace.id, { [key]: null });
        continue;
      }
      if (!key.startsWith(HOST_BRIDGE_COMMAND_PREFIX)) continue;
      const opId = key.slice(HOST_BRIDGE_COMMAND_PREFIX.length);
      if (!opId || this.processing.has(opId)) continue;
      const parsed = HostBridgeCommandSchema.safeParse(raw);
      if (!parsed.success) {
        void this.write(paseo, workspace.id, { [key]: null });
        continue;
      }
      const command = parsed.data;
      if (command.id !== opId) {
        void this.write(paseo, workspace.id, { [key]: null });
        continue;
      }
      const seenAt = this.processed.get(opId);
      if (seenAt !== undefined && now - seenAt <= HOST_BRIDGE_COMMAND_TTL_MS) continue;
      this.processed.set(opId, now);
      if (this.processed.size > 1000) {
        for (const [id, at] of this.processed) if (now - at > HOST_BRIDGE_COMMAND_TTL_MS) this.processed.delete(id);
      }
      const requested = Date.parse(command.requestedAt);
      if (!Number.isFinite(requested) || now - requested > HOST_BRIDGE_COMMAND_TTL_MS) {
        void this.finish(paseo, workspace.id, key, opId, { v: HOST_BRIDGE_VERSION, ok: false, error: "command expired", at: this.now() });
        continue;
      }
      this.processing.add(opId);
      void this.runCommand(paseo, workspace.id, key, opId, command);
    }
  }

  private async runCommand(paseo: PaseoApi, workspaceId: string, key: string, opId: string, command: { method: string; input: unknown }): Promise<void> {
    try {
      if (!HOST_BRIDGE_ACTIONS.has(command.method)) throw new Error(`action not allowed from another host: ${command.method}`);
      const output = await this.options.invoke(command.method, command.input, paseo);
      const safe = output === undefined ? null : JSON.parse(JSON.stringify(output));
      await this.finish(paseo, workspaceId, key, opId, { v: HOST_BRIDGE_VERSION, ok: true, output: safe, at: this.now() });
    } catch (error) {
      await this.finish(paseo, workspaceId, key, opId, {
        v: HOST_BRIDGE_VERSION,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        at: this.now(),
      });
    } finally {
      this.processing.delete(opId);
      this.requestPublish();
    }
  }

  private async finish(paseo: PaseoApi, workspaceId: string, commandKey: string, opId: string, result: unknown): Promise<void> {
    const resultKey = `${HOST_BRIDGE_RESULT_PREFIX}${opId}`;
    await this.write(paseo, workspaceId, { [commandKey]: null, [resultKey]: result });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.detachCommands();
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
