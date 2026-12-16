import { needsPeerName, projectLabels } from "./project-names";
import { getPaseoClient, useHosts, openExternalUrl, usePaseo, useRpc, useSettings, useTranslation, type PluginIconProps, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Pressable, Text, useWindowDimensions, View } from "react-native";
import { archiveRunRpc, dismissLaunchRpc, listPlaybooks, markRunSeenRpc } from "../shared/contracts";
import { gateText, isWaiting, needsReview, waitsForHuman } from "../shared/gates";
import { BringBack, DeferForm, WaitingInfo } from "./defer";
import { PanelHeader } from "./panel-header-view";
import { headerPad, HEADER, SUMMARY_LINE, TABS, TAB_ICONS, tabParts } from "./panel-header";
import { overviewSettings } from "../shared/overview-settings";
import { canToggleTab, effectiveTab, normalizeOpenTabs, openTab, toggleTab, visibleTabs, PANEL_TABS, type PanelTab } from "../shared/panel-tabs";
import { DEFAULT_PLAYBOOK_SORT, PLAYBOOK_SORTS, sortPlaybooks, type PlaybookSort } from "../shared/sort";
import { blockersText, isActive, isPaused, isPipeline, isTerminal, type Gate, type RunSummary, type StepSummary } from "../shared/types";
import { slowDetail, slowView } from "../shared/slow";
import { useSlowSteps } from "./slow";
import { groupByProject, type ProjectCounts } from "./project-groups";
import { ATTENTION_SHOWN, blockKey, blocksOf, columnsOf, columnState, openStepTones, expandedBlocksOf, mainSteps, NOTHING_EXPANDED, summarizeGroup, toggleKey, type CollapseState, type StepTone, type Column, type Expanded, type GroupSummary } from "./run-collapse";
import { runLine, runTone, toneColor, type Tone } from "./run-line";
import { laneTone } from "./lane-tone";
import { TONE_RANK } from "./tone-color";
import { AnalyticsView } from "./analytics";
import { OffHoursView } from "./off-hours";
import { QuotaView } from "./quota";
import { Raised } from "./raise";
import { RunExemptTag, RunPriorityMenu } from "./run-priority-menu";
import { useReduceMotion } from "./graph";
import { LABEL_WIDTH, labelLayout, ROW_HEIGHT } from "./layout";
import { needsYouRowKey } from "./overview-row-key";
import { RunScriptProgress } from "./script-progress";
import { useOverview, type OverviewStore } from "./overview-store";
import { GETTING_STARTED_URL } from "./panel";
import { PreReleaseFlag } from "./pre-release";
import { ProfilesView } from "./profiles";
import { ProjectManagerMenu } from "./project_manager-menu";
import { defaultProject, projectTarget, projectsOf, runButtonState, runnablePlaybooks } from "./run-form";
import { Button, GateActions } from "./sheet";
import { messages } from "./i18n";
import { OverviewRunForm, RunPlaybookButton } from "./start-form";
import { openJobsLabel, Stages, batchName } from "./stages";
import { stepShortTitle, stepTitle, stepTitleOf, withAlpha, type Theme } from "./theme";
import { semanticColor } from "./semantic-colors";
import { usePeerHostOverviews } from "./host-bridge";
import { hostKey, hostOf, isRemote, withHost, type HostRef, type HostedLaunch, type HostedRun } from "./peer-snapshot";
import { hostViewSettings } from "../shared/host-view-settings";

/** The panel's translator, for the helpers that build text outside a component. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type T = (key: any, params?: any) => string;

/** Id of the Playbooks screen, opened from the sidebar row. */
export const SCREEN_ID = "playbooks";

/** The screen's store, for the rows that refresh it after an action (deciding a gate, marking a run seen). */
const StoreContext = createContext<OverviewStore | null>(null);
const HostRefreshContext = createContext<(() => void) | null>(null);

function useStoreRefresh(): () => void {
  const store = useContext(StoreContext);
  const refreshHosts = useContext(HostRefreshContext);
  return () => {
    store?.refresh();
    refreshHosts?.();
  };
}

// ---------------------------------------------------------------- sidebar row

/**
 * "Playbooks" in the sidebar, with the number of gates waiting for a human as an accent badge on
 * its icon. Not in `trailing`: the host renders that slot beside the row's pressable, outside its
 * focus ring and hover.
 */
export function PlaybooksSidebarItem(props: PluginSidebarItemProps & { store: OverviewStore }) {
  const { theme } = props;
  const { count } = useOverview(props.store);
  const { t } = useTranslation(messages);
  const icon = useMemo(() => (count > 0 ? badgedIcon(theme, count, t("needsYou", { count })) : "Workflow"), [theme, count, t]);
  return (
    <SidebarRow
      icon={icon}
      label={t("title")}
      active={props.currentScreen?.screenId === SCREEN_ID}
      onPress={() => props.openScreen({ screenId: SCREEN_ID })}
    />
  );
}

/** The Playbooks icon with the waiting count in an accent bubble on its corner. */
function badgedIcon(theme: Theme, count: number, description: string) {
  return function BadgedIcon(props: PluginIconProps) {
    const bubble = Math.max(12, Math.round(props.size * 0.8));
    return (
      <View style={{ width: props.size, height: props.size }}>
        <Icon name="Workflow" size={props.size} color={props.color} />
        <View
          accessibilityLabel={description}
          style={{
            position: "absolute",
            top: -bubble / 2,
            right: -bubble / 2,
            minWidth: bubble,
            height: bubble,
            paddingHorizontal: 2,
            borderRadius: bubble / 2,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: theme.colors.accent,
            borderWidth: 1,
            borderColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: Math.round(bubble * 0.62), lineHeight: bubble - 2, fontWeight: "700" }}>
            {count > 99 ? "99+" : count}
          </Text>
        </View>
      </View>
    );
  };
}

function Badge(props: { theme: Theme; count: number }) {
  const { theme } = props;
  return (
    <View
      style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: theme.colors.accent }}
    >
      <Text style={{ color: theme.colors.accentForeground, fontSize: 11, fontWeight: "700" }}>{props.count > 99 ? "99+" : props.count}</Text>
    </View>
  );
}

// ---------------------------------------------------------------- data

interface WorkspaceInfo {
  id: string;
  label: string;
  projectId: string;
  projectLabel: string;
}

/** The host's workspaces, kept current by an owned list subscription. */
/** The definitions of the projects are listed this long after the screen opens, so the run list request is served first. */
const DEFINITIONS_DELAY_MS = 1_200;

/** True once `ms` have passed since the component mounted. */
function useAfter(ms: number): boolean {
  const [passed, setPassed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setPassed(true), ms);
    return () => clearTimeout(timer);
  }, [ms]);
  return passed;
}

function useWorkspaces(): WorkspaceInfo[] {
  const paseo = usePaseo();
  const [workspaces, setWorkspaces] = useState<Map<string, WorkspaceInfo>>(new Map());
  useEffect(() => {
    const lifetime = new AbortController();
    const info = (workspace: { id: string; title?: string | null; name: string; projectId: string; projectDisplayName: string }): WorkspaceInfo => ({
      id: workspace.id,
      label: workspace.title || workspace.name,
      projectId: workspace.projectId,
      projectLabel: workspace.projectDisplayName,
    });
    void paseo.workspaces
      .list({ subscribe: {} })
      .then(({ subscription }) => {
        if (lifetime.signal.aborted) return void subscription.release();
        const stop = subscription.subscribe({
          snapshot: ({ entries }) => setWorkspaces(new Map(entries.map((workspace) => [workspace.id, info(workspace)]))),
          update: (message) => {
            if (message.type !== "workspace_update") return;
            const update = message.payload;
            setWorkspaces((current) => {
              const next = new Map(current);
              if (update.kind === "upsert") next.set(update.workspace.id, info(update.workspace));
              else next.delete(update.id);
              return next;
            });
          },
        });
        lifetime.signal.addEventListener("abort", () => {
          stop();
          void subscription.release();
        });
        return undefined;
      })
      .catch((error) => {
        if (!lifetime.signal.aborted) console.error("[playbooks] workspace observation failed", error);
      });
    return () => lifetime.abort();
  }, [paseo]);
  return useMemo(() => [...workspaces.values()], [workspaces]);
}

interface RegistryProject {
  projectId: string;
  label: string;
  root: string;
}

/** The daemon's registered projects, workspace or not: listed on mount and again after each project update. */
function useRegistryProjects(hostId: string): RegistryProject[] {
  const paseo = usePaseo();
  type Projects = Awaited<ReturnType<typeof paseo.projects.list>>["projects"];
  const [projects, setProjects] = useState<Projects>([]);
  useEffect(() => {
    let alive = true;
    const load = () =>
      paseo.projects
        .list()
        .then(({ projects: listed }) => {
          if (alive) setProjects(listed);
        })
        .catch((error) => console.error("[playbooks] project list failed", error));
    void load();
    const stop = paseo.projects.subscribe(() => void load());
    return () => {
      alive = false;
      stop();
    };
  }, [paseo]);
  const hosts = useHosts();
  const peers = projects.some(needsPeerName) ? hosts.filter((h) => h.status === "online" && h.serverId !== hostId) : [];
  const peerProjects = useQueries({
    queries: peers.map(({ serverId }) => ({
      queryKey: ["playbooks", "project-names", serverId],
      queryFn: async () => (await getPaseoClient(serverId).projects.list()).projects,
      refetchInterval: 30_000,
      retry: false,
    })),
    combine: (lists) => lists.flatMap((list) => list.isError ? [] : list.data ?? []),
  });
  return useMemo(() => {
    const labels = projectLabels(projects, peerProjects);
    return projects.map(({ projectId, projectRootPath }) => ({ projectId, label: labels.get(projectId)!, root: projectRootPath }));
  }, [projects, peerProjects]);
}

/** The open gates a human is asked for: one still with its role decider (the advisor) is not a question until it escalates. */
function pendingGates(run: RunSummary): Gate[] {
  return run.gates.filter(waitsForHuman);
}

/** A run's name in lists: its first text input (the request), else its id; a batch's stage and jobs. */
function runTitle(t: T, run: RunSummary): string {
  if (run.batch) return `${batchName(run, t)} · ${t("cards.group.jobs", { count: run.jobs.length })}`;
  return run.title ?? run.id;
}

function shortId(run: RunSummary): string {
  return run.id.replace(/^run_/, "");
}

function ago(t: T, iso: string): string {
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (seconds < 60) return t("cards.ago.now");
  if (seconds < 3600) return t("cards.ago.minutes", { n: Math.floor(seconds / 60) });
  if (seconds < 86_400) return t("cards.ago.hours", { n: Math.floor(seconds / 3600) });
  return t("cards.ago.days", { n: Math.floor(seconds / 86_400) });
}

function gateKindLabel(t: T, gate: Gate): string {
  return gate.kind === "ask" ? t("cards.gate.answer") : gate.kind === "loop_limit" ? t("cards.gate.loopLimit") : gate.kind === "admission" ? t("cards.gate.admission") : gate.kind === "permission" ? t("cards.gate.permission") : gate.kind === "manager_question" ? t("cards.gate.question") : t("cards.gate.decide");
}

function toneIcon(tone: Tone): string {
  switch (tone) {
    case "running":
      return "LoaderCircle";
    case "waiting":
      return "CircleDot";
    case "dependency":
      return "Link";
    case "paused":
      return "CirclePause";
    case "failed":
      return "CircleX";
    case "canceled":
      return "CircleMinus";
    default:
      return "CircleCheck";
  }
}

/** Something is still happening: the icon and the ring move. */
function isMoving(tone: Tone): boolean {
  return tone === "running" || tone === "waiting";
}

const LIVE = new Set(["running", "waiting", "reported", "queued", "ready", "failed"]);

/** "On hold: <why>, retries 14:05": what the panel says of a run rate limiting holds (new steps only; running ones finish). */
export function holdText(t: T, locale: string, hold: { reason: string; retryAt: string | null }): string {
  const retry = hold.retryAt ? new Date(hold.retryAt) : null;
  return retry && Number.isFinite(retry.getTime()) ? t("cards.hold.retry", { reason: hold.reason, time: retry.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) }) : t("cards.hold.text", { reason: hold.reason });
}

/**
 * Where a run stands on its line: the column of its furthest live step (Done once completed),
 * the columns of every live step, and its tone.
 */
function progress(t: T, locale: string, run: RunSummary): { position: number; marks: number[]; tone: Tone; status: string } {
  return { ...progressStatus(t, locale, run), tone: runTone(run, isActive(run)) };
}

function progressStatus(t: T, locale: string, run: RunSummary): { position: number; marks: number[]; tone: Tone; status: string } {
  const steps = mainSteps(run);
  const done = steps.length;

  if (run.status === "completed") {
    if (isActive(run)) return { position: done, marks: [done], tone: "running", status: t("cards.status.doneWrapping") };
    return { position: done, marks: [done], tone: run.seenAt ? "seen" : "done", status: t("cards.status.done") };
  }
  const live = steps.flatMap((step, index) => (LIVE.has(run.steps[step.id]?.status ?? "pending") ? [index] : []));
  const completed = steps.flatMap((step, index) => (run.steps[step.id]?.status === "completed" ? [index] : []));
  const marks = live.length > 0 ? live : [Math.min(done, (completed.at(-1) ?? -1) + 1)];
  const position = Math.max(...marks);
  const at = steps[position] ? stepTitle(steps[position]!) : t("cards.status.done");
  if (run.status === "failed" || run.status === "canceled") return { position, marks, tone: run.status, status: t(run.status === "failed" ? "cards.status.failedAt" : "cards.status.canceledAt", { step: at }) };
  if (isPaused(run)) return { position, marks, tone: "paused", status: t("cards.status.pausedAt", { step: at }) };
  const gates = pendingGates(run);
  if (gates.length > 0) return { position, marks, tone: "waiting", status: t("cards.status.readyForYou", { steps: gates.map((gate) => stepTitleOf(run.playbook, gate.stepId)).join(", ") }) };
  const named = (status: string) => steps.filter((step) => run.steps[step.id]?.status === status).map(stepTitle);
  const running = named("running");
  // Only waiting on other PRs or runs: teal, not "working" (ADR 2026-12-01-dependency-wait). A rate hold on top is named after it: the two causes stay apart.
  if (run.dependencyWait) {
    const waiting = running.join(", ");
    const text = t("cards.status.dependencyWait", { blockers: blockersText(run.dependencyWait), steps: waiting });
    return { position, marks, tone: "dependency", status: run.rateHold ? `${text} · ${holdText(t, locale, run.rateHold)}` : text };
  }
  // Rate limiting holds only new steps: running ones finish. A human gate (above) is never hidden by a hold.
  if (run.rateHold) return { position, marks, tone: running.length > 0 ? "running" : "paused", status: running.length > 0 ? t("cards.status.workingHold", { steps: running.join(", "), hold: holdText(t, locale, run.rateHold) }) : holdText(t, locale, run.rateHold) };
  if (running.length > 0) return { position, marks, tone: "running", status: t("cards.status.working", { steps: running.join(", ") }) };
  const queued = named("queued");
  if (queued.length > 0) return { position, marks, tone: "waiting", status: t("cards.status.waitingSlot", { steps: queued.join(", ") }) };
  return { position, marks, tone: "running", status: t("cards.status.managerWorking") };
}

/** 1 → 0.3 → 1, forever, while `active` (and motion is allowed); 1 otherwise. */
function usePulse(active: boolean): Animated.Value {
  const reduceMotion = useReduceMotion();
  const value = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    if (!active || reduceMotion) {
      value.setValue(1);
      return;
    }
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(value, { toValue: 0.3, duration: 800, useNativeDriver: false }),
        Animated.timing(value, { toValue: 1, duration: 800, useNativeDriver: false }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [active, reduceMotion, value]);
  return value;
}

/** A status icon that spins while the run works and pulses while it waits. */
function ToneIcon(props: { tone: Tone; color: string; size?: number }) {
  const { tone } = props;
  const reduceMotion = useReduceMotion();
  const spinning = tone === "running" && !reduceMotion;
  const spin = useRef(new Animated.Value(0)).current;
  const pulse = usePulse(tone === "waiting");
  useEffect(() => {
    if (!spinning) {
      spin.setValue(0);
      return;
    }
    const loop = Animated.loop(Animated.timing(spin, { toValue: 1, duration: 1100, easing: Easing.linear, useNativeDriver: false }));
    loop.start();
    return () => loop.stop();
  }, [spinning, spin]);
  return (
    <Animated.View
      style={{
        opacity: tone === "waiting" ? pulse.interpolate({ inputRange: [0.3, 1], outputRange: [0.45, 1] }) : 1,
        transform: [{ rotate: spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) }],
      }}
    >
      <Icon name={toneIcon(tone)} size={props.size ?? 13} color={props.color} />
    </Animated.View>
  );
}

// ---------------------------------------------------------------- screen

export function PlaybooksScreen(props: PluginScreenProps & { store: OverviewStore }) {
  const { t, locale } = useTranslation(messages);
  const { theme, layout, navigation, store } = props;
  const registry = useRegistryProjects(props.host.id);
  const listedWorkspaces = useWorkspaces();
  const workspaces = useMemo(() => {
    const labels = new Map(registry.map(({ projectId, label }) => [projectId, label]));
    return listedWorkspaces.map((workspace) => ({
      ...workspace,
      projectLabel: labels.get(workspace.projectId) ?? workspace.projectLabel,
    }));
  }, [listedWorkspaces, registry]);
  const [projectFilter, setProjectFilter] = useState<string | null | undefined>(undefined);
  const [workspaceFilter, setWorkspaceFilter] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  // The order of the playbooks: kept by the host (default Name, which never jumps); a pick shows at once, before the save lands.
  const settings = useSettings(overviewSettings);
  const [picked, setPicked] = useState<PlaybookSort | null>(null);
  const playbookSort: PlaybookSort = picked ?? (settings.status === "ready" ? settings.values.sort : DEFAULT_PLAYBOOK_SORT);
  // The tabs added next to Runs: kept by the host with the sort (empty by default); a change shows at once, before the save lands.
  const [selectedTab, setSelectedTab] = useState<PanelTab>("runs");
  const [pickedTabs, setPickedTabs] = useState<PanelTab[] | null>(null);
  const openTabs = pickedTabs ?? (settings.status === "ready" ? normalizeOpenTabs(settings.values.openTabs) : []);
  const tab = effectiveTab({ open: openTabs, selected: selectedTab });
  const applyTabs = (next: { open: PanelTab[]; selected: PanelTab }) => {
    setSelectedTab(next.selected);
    setPickedTabs(next.open);
    if (settings.status === "ready") void settings.save({ ...settings.values, openTabs: next.open }, settings.revision);
  };
  // Every way of selecting a tab goes through here, so a link to a tab that is not open opens it instead of showing nothing.
  const selectTab = (target: PanelTab) => applyTabs(openTab({ open: openTabs, selected: tab }, target));
  // The "+" menu shows or hides a tab; the one being shown stays.
  const flipTab = (target: PanelTab) => applyTabs(toggleTab({ open: openTabs, selected: tab }, target));
  // The sidebar badge and this screen share one store: one agent subscription, one request per change.
  const overview = useOverview(store);
  const toast = useToast();
  useEffect(() => store.watchRuns(), [store]);
  const queryClient = useQueryClient();
  // Run Playbook: each project's playbooks are listed from its first workspace (the panel's query, same cache key), or from its root checkout when it has none.
  const listDefinitions = useRpc(listPlaybooks);
  const runProjects = useMemo(() => projectsOf(workspaces, registry), [workspaces, registry]);
  const [refreshTick, setRefreshTick] = useState(0);
  const quotaWorkspaces = useMemo(() => runProjects.filter(({ workspaceId }) => workspaceId !== "").map(({ projectId, workspaceId }) => ({ projectId, workspaceId })), [runProjects]);
  // The runs go first: the definitions of every project (a read of each project's files) start after a short head start.
  const definitionsReady = useAfter(DEFINITIONS_DELAY_MS);
  const definitions = useQueries({
    queries: runProjects.map((candidate) => ({
      enabled: definitionsReady,
      queryKey: ["playbooks", "definitions", candidate.workspaceId || `project:${candidate.projectId}`],
      queryFn: () => listDefinitions(projectTarget(candidate)),
      refetchInterval: 30_000,
    })),
  });
  const runnableOf = new Map(runProjects.map((candidate, index) => [candidate.projectId, runnablePlaybooks(definitions[index]?.data?.entries ?? [])]));
  const runnableProjects = runProjects.filter((candidate) => (runnableOf.get(candidate.projectId)?.length ?? 0) > 0);
  const runState = runButtonState(runnableProjects.length, !definitionsReady || definitions.some((query) => query.isLoading));
  const [runForm, setRunForm] = useState(false);

  // Hosts configured on this client, with the screen's own host first.
  const configuredHosts = useHosts();
  const hostSettings = useSettings(hostViewSettings);
  const hostChoices = useMemo(() => {
    const list: Array<{ serverId: string; label: string; status: string }> = [];
    const seen = new Set<string>();
    const add = (host: { serverId: string; label: string; status: string }) => {
      if (seen.has(host.serverId)) return;
      seen.add(host.serverId);
      list.push(host);
    };
    add({ serverId: props.host.id, label: props.host.label, status: "online" });
    for (const host of configuredHosts) add({ serverId: host.serverId, label: host.label || host.serverId, status: host.status });
    return list;
  }, [configuredHosts, props.host.id, props.host.label]);
  const allHostIds = useMemo(() => hostChoices.map((host) => host.serverId), [hostChoices]);
  const [pickedHosts, setPickedHosts] = useState<string[] | null>(null);
  const savedHosts = pickedHosts ?? (hostSettings.status === "ready" ? hostSettings.values.hosts : undefined);
  const selectedHostIds = useMemo(() => {
    if (!savedHosts) return allHostIds;
    const kept = savedHosts.filter((id) => allHostIds.includes(id));
    return kept.length > 0 ? kept : allHostIds;
  }, [savedHosts, allHostIds]);
  const selectedHostsKey = JSON.stringify(selectedHostIds);
  const selectedSet = useMemo(() => new Set(selectedHostIds), [selectedHostsKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveHosts = (next: string[]) => {
    setPickedHosts(next);
    if (hostSettings.status === "ready") void hostSettings.save({ ...hostSettings.values, hosts: next }, hostSettings.revision);
  };
  const toggleHost = (serverId: string) => {
    const next = selectedHostIds.includes(serverId)
      ? selectedHostIds.length > 1 ? selectedHostIds.filter((id) => id !== serverId) : selectedHostIds
      : [...selectedHostIds, serverId];
    saveHosts(next);
  };
  const includeActive = selectedSet.has(props.host.id);
  const peerHosts = useMemo(
    () => hostChoices.filter((host) => host.serverId !== props.host.id && selectedSet.has(host.serverId)),
    [hostChoices, props.host.id, selectedHostsKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const { byHost: peerStateById, refresh: refreshPeers } = usePeerHostOverviews(peerHosts, refreshTick);
  const localHost: HostRef = useMemo(() => ({ serverId: null, label: props.host.label, online: true }), [props.host.label]);
  const selectedPeers = peerHosts.map((host) => peerStateById.get(host.serverId)).filter((state): state is NonNullable<typeof state> => Boolean(state));
  const allRuns = useMemo(() => {
    const local = includeActive ? (overview.runs ?? []).map((run) => withHost(run, localHost)) : [];
    const remote = selectedPeers.flatMap((state) => state.runs.map((run) => withHost(run, { serverId: state.serverId, label: state.label, online: state.online })));
    return [...local, ...remote] as HostedRun[];
  }, [includeActive, overview.runs, localHost, selectedPeers]);
  const allLaunches = useMemo(() => {
    const local = includeActive ? (overview.launches ?? []).map((launch) => withHost(launch, localHost)) : [];
    const remote = selectedPeers.flatMap((state) => state.launches.map((launch) => withHost(launch, { serverId: state.serverId, label: state.label, online: state.online })));
    return [...local, ...remote] as HostedLaunch[];
  }, [includeActive, overview.launches, localHost, selectedPeers]);
  const remoteWorkspaces = useMemo(() => {
    const list: WorkspaceInfo[] = [];
    for (const state of selectedPeers) for (const workspace of state.workspaces) list.push({ id: workspace.id, label: workspace.label, projectId: workspace.projectId, projectLabel: workspace.projectLabel });
    return list;
  }, [selectedPeers]);
  const allWorkspaceInfos = useMemo(() => {
    const map = new Map<string, WorkspaceInfo>();
    for (const workspace of workspaces) map.set(workspace.id, workspace);
    for (const workspace of remoteWorkspaces) map.set(workspace.id, workspace);
    return [...map.values()];
  }, [workspaces, remoteWorkspaces]);
  const byId = useMemo(() => new Map(allWorkspaceInfos.map((workspace) => [workspace.id, workspace])), [allWorkspaceInfos]);
  const names = useMemo(() => new Map(allWorkspaceInfos.map((workspace) => [workspace.id, workspace.label])), [allWorkspaceInfos]);
  const projectOf = (run: RunSummary) => byId.get(run.workspaceId)?.projectId ?? run.projectId;
  const projectChips = chipsOf(allRuns, projectOf, (run) => byId.get(run.workspaceId)?.projectLabel ?? run.projectId);
  const projects = [
    ...projectChips,
    ...runProjects.filter((candidate) => !projectChips.some((chip) => chip.id === candidate.projectId))
      .map((candidate) => ({ id: candidate.projectId, label: candidate.label, needsYou: 0 })),
  ];
  const project = projectFilter === undefined
    ? props.params.projectId ?? byId.get(props.params.workspaceId ?? "")?.projectId ?? null
    : projectFilter;
  const inProject = allRuns.filter((run) => !project || projectOf(run) === project);
  const workspaceChips = project ? chipsOf(inProject, (run) => run.workspaceId, (run) => names.get(run.workspaceId) ?? run.workspaceId) : [];
  const scope = workspaceFilter && workspaceChips.some((chip) => chip.id === workspaceFilter) ? workspaceFilter : null;
  const inScope = inProject.filter((run) => !scope || run.workspaceId === scope);
  const launches = allLaunches.filter((launch) =>
    (!project || launch.projectId === project) && (!scope || launch.workspaceId === scope));
  const deferred = launches.filter((launch) => launch.deferred);
  const reservations = launches.filter((launch) => !launch.deferred);
  const isDone = (run: RunSummary) => run.status === "completed" && !isActive(run);
  // Done runs, opened or not, are listed with Show done; everything else (working, waiting, failed) always.
  const runs = inScope.filter((run) => showDone || !isDone(run)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // Group by project: off by default, kept by the host with the sort; a pick shows at once, before the save lands.
  const [pickedGrouping, setPickedGrouping] = useState<boolean | null>(null);
  const grouped = pickedGrouping ?? (settings.status === "ready" ? settings.values.groupByProject : false);
  // Collapsed playbooks and blocks (ADR 2026-12-02-collapsible-runs-panel): what the user unfolded is kept by the host, like the grouping; a click shows at once.
  const [pickedExpanded, setPickedExpanded] = useState<Expanded | null>(null);
  const expanded: Expanded = pickedExpanded ?? (settings.status === "ready" ? settings.values.expanded : NOTHING_EXPANDED);
  const toggleExpanded = (kind: keyof Expanded, key: string) => {
    const next: Expanded = { ...expanded, [kind]: toggleKey(expanded[kind], key) };
    setPickedExpanded(next);
    if (settings.status === "ready") void settings.save({ ...settings.values, expanded: { playbooks: [...next.playbooks], blocks: [...next.blocks] } }, settings.revision);
  };
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(new Set());
  const playbookGroupsOf = (list: RunSummary[]) => {
    const byPlaybook = new Map<string, RunSummary[]>();
    // A singleton's batches go under the singleton; its pipeline shows as its stages.
    const key = (run: RunSummary) => run.batch?.playbook ?? run.playbook.id;
    for (const run of list) byPlaybook.set(key(run), [...(byPlaybook.get(key(run)) ?? []), run]);
    const pipelines = allRuns.filter(isPipeline);
    const groups = [...byPlaybook.entries()].map(([id, list]) => ({ id, runs: list, playbook: list[0]!.playbook, pipeline: pipelines.find((run) => run.playbook.id === id && !isTerminal(run.status)) }));
    return sortPlaybooks(groups, playbookSort, (group) => ({
      id: group.id,
      title: group.playbook.title,
      updatedAt: group.runs.reduce((latest, run) => (run.updatedAt > latest ? run.updatedAt : latest), ""),
      createdAt: group.runs.reduce((latest, run) => (run.createdAt > latest ? run.createdAt : latest), ""),
      statusRank: Math.min(...group.runs.map((run) => TONE_RANK[progress(t, locale, run).tone])),
    }));
  };
  const groups = useMemo(() => playbookGroupsOf(runs), [runs, playbookSort, t, locale]); // eslint-disable-line react-hooks/exhaustive-deps
  // The project a run runs in (a global playbook's run goes under its own project), blocked or failed projects first.
  const sections = useMemo(
    () => (grouped ? groupByProject(runs, projectOf, (run) => byId.get(run.workspaceId)?.projectLabel ?? run.projectId).map((section) => ({ ...section, groups: playbookGroupsOf(section.runs) })) : []),
    [grouped, runs, byId, playbookSort, t, locale], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // Same order as the groups below, so "Needs you" does not jump either.
  const needs = groups.flatMap((group) => group.runs.flatMap((run) => run.gates.filter(needsReview).map((gate) => ({ run, gate }))));
  // Deferred after a review: still open and decidable, but not asked for now.
  const waiting = groups.flatMap((group) => group.runs.flatMap((run) => run.gates.filter(isWaiting).map((gate) => ({ run, gate }))));

  const counts = {
    needsYou: needs.length,
    waiting: waiting.length,
    // A live pipeline stays running while it exists, idle or not: only its batches count.
    working: runs.filter((run) => !isPipeline(run) && isActive(run) && !isPaused(run) && pendingGates(run).length === 0).length,
    paused: runs.filter((run) => isPaused(run)).length,
    // Counted even when hidden, so new done runs are not missed.
    done: inScope.filter(isDone).length,
    failed: runs.filter((run) => run.status === "failed").length,
    canceled: runs.filter((run) => run.status === "canceled").length,
  };

  const playbookSortOptions = PLAYBOOK_SORTS.map((sort) => ({ key: sort.key, label: t(`cards.playbookSort.${sort.key}.label`), hint: t(`cards.playbookSort.${sort.key}.hint`) }));
  const pad = headerPad(layout.compact);
  const summaryGroup = (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8, flexShrink: 0, ...(layout.compact ? {} : { height: SUMMARY_LINE }) }}>
      <PreReleaseFlag theme={theme} alignRight />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, flexShrink: 0 }}>
            <Text style={{ color: semanticColor(theme, "waiting") }}>{counts.needsYou}</Text> {t("cards.summary.needsYou", { count: counts.needsYou })} ·{" "}
            <Text style={{ color: semanticColor(theme, "running") }}>{counts.working}</Text> {t("cards.summary.working")}
            {counts.waiting > 0 ? ` · ${t("cards.summary.waiting", { count: counts.waiting })}` : ""}
            {counts.paused > 0 ? ` · ${t("cards.summary.paused", { count: counts.paused })}` : ""}
            {counts.failed > 0 ? (
              <>
                {" · "}
                <Text style={{ color: semanticColor(theme, "failed") }}>{counts.failed}</Text> {t("cards.summary.failed")}
              </>
            ) : null}
            {counts.canceled > 0 ? (
              <>
                {" · "}
                <Text style={{ color: semanticColor(theme, "canceled") }}>{counts.canceled}</Text> {t("cards.summary.canceled")}
              </>
            ) : null}
            {counts.done > 0 ? (
              <>
                {" · "}
                <Text style={{ color: semanticColor(theme, "done") }}>{counts.done}</Text> {t("cards.summary.done")}
              </>
            ) : null}
          </Text>
    </View>
  );
  const showHost = selectedHostIds.length > 1 || !selectedSet.has(props.host.id);
  const peerProblems = selectedPeers.flatMap((state) =>
    state.error ? [{ host: state.label, text: t("cards.host.errorLine", { host: state.label, error: state.error }) }]
    : !state.online ? [{ host: state.label, text: t("cards.host.offlineLine", { host: state.label }) }] : []);
  const activeLoaded = !includeActive || overview.runs !== null;
  const peersLoaded = selectedPeers.length === peerHosts.length && selectedPeers.every((state) => !state.loading);
  const loaded = activeLoaded && peersLoaded;
  const showLoading = !loaded && allRuns.length === 0 && !overview.error;
  const onOpenWorkspace = navigation ? (workspaceId: string, host?: HostRef) => navigation.openWorkspace({ workspaceId, ...(host?.serverId ? { serverId: host.serverId, ...(navigation.supportsFocusHost === true ? { focusHost: true } : {}) } : {}) }) : undefined;
  const onOpenAgent = navigation ? (agentId: string, host?: HostRef) => navigation.openAgent({ agentId, ...(host?.serverId ? { serverId: host.serverId, ...(navigation.supportsFocusHost === true ? { focusHost: true } : {}) } : {}) }) : undefined;
  return (
    <StoreContext.Provider value={store}>
    <HostRefreshContext.Provider value={refreshPeers}>
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: theme.colors.surface0 }}>
      <View style={{ flex: 1 }}>
        <View style={{ zIndex: 60 }}>
          <PanelHeader
            theme={theme}
            compact={layout.compact}
            summary={summaryGroup}
            actions={
              <>
            <RunPlaybookButton theme={theme} compact={layout.compact} loading={runState === "loading"} emptyReason={runState === "empty" ? (runProjects.length === 0 ? t("form.noWorkspaces") : t("form.noRunnable")) : undefined} onPress={() => setRunForm(true)} />
            {onOpenAgent ? <ProjectManagerMenu theme={theme} compact={layout.compact} projects={registry} openAgent={onOpenAgent} /> : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("panel.refresh")}
              hitSlop={8}
              onPress={() => {
                store.refresh();
                setRefreshTick((tick) => tick + 1);
                void queryClient.invalidateQueries({ queryKey: ["playbooks"] });
              }}
              style={{ borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, padding: 7 }}
            >
              <Icon name="RefreshCw" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
              </>
            }
          />
          <TabBar theme={theme} compact={layout.compact} open={openTabs} selected={tab} onSelect={selectTab} onToggle={flipTab} />
        </View>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: pad, gap: 18 }}>
        {layout.compact ? <View style={{ zIndex: 50 }}>{summaryGroup}</View> : null}


        {tab === "analytics" ? (
          <AnalyticsView theme={theme} />
        ) : tab === "quota" ? (
          <QuotaView theme={theme} workspaces={quotaWorkspaces} refreshSignal={refreshTick} />
        ) : tab === "offHours" ? (
          <OffHoursView theme={theme} workspaces={quotaWorkspaces} refreshSignal={refreshTick} />
        ) : tab === "profiles" ? (
          <ProfilesView theme={theme} workspaces={workspaces} />
        ) : (
          <>
        <View style={{ gap: 8 }}>
          {/* The playbook sort sits at the right of the filter row, in the Runs tab only; zIndex so its menu opens over what follows. */}
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, zIndex: 50 }}>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <HostMenu theme={theme} hosts={hostChoices} selected={selectedHostIds} onToggle={toggleHost} onAll={() => saveHosts(allHostIds)} />
            <Chip
              theme={theme}
              label={t("cards.chip.allProjects")}
              selected={!project}
              onPress={() => {
                setProjectFilter(null);
                setWorkspaceFilter(null);
              }}
            />
            {projects.map((chip) => (
              <Chip
                key={chip.id}
                theme={theme}
                label={chip.label}
                count={chip.needsYou}
                selected={project === chip.id}
                onPress={() => {
                  setProjectFilter(project === chip.id ? null : chip.id);
                  setWorkspaceFilter(null);
                }}
              />
            ))}
            <Chip theme={theme} label={t("cards.byProject.toggle")} icon={grouped ? "Check" : undefined} selected={grouped} onPress={() => {
              setPickedGrouping(!grouped);
              if (settings.status === "ready") void settings.save({ ...settings.values, groupByProject: !grouped }, settings.revision);
            }} />
            <Chip theme={theme} label={t("cards.chip.showDone")} icon={showDone ? "Check" : undefined} selected={showDone} onPress={() => setShowDone(!showDone)} />
          </View>
          <View style={{ flexShrink: 0 }}>
          <SortMenu
            theme={theme}
            outline
            align="right"
            ariaLabel={(current) => t("cards.sortLabel.playbooks", { current })}
            options={playbookSortOptions}
            value={playbookSort}
            onChange={(key) => {
              setPicked(key);
              if (settings.status === "ready") void settings.save({ ...settings.values, sort: key }, settings.revision);
            }}
          />
          </View>
          </View>
          {project && workspaceChips.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: theme.colors.border }}>
              <Chip theme={theme} small label={t("cards.chip.allWorkspaces")} selected={!scope} onPress={() => setWorkspaceFilter(null)} />
              {workspaceChips.map((chip) => (
                <Chip
                  key={chip.id}
                  theme={theme}
                  small
                  label={chip.label}
                  count={chip.needsYou}
                  selected={scope === chip.id}
                  onPress={() => setWorkspaceFilter(scope === chip.id ? null : chip.id)}
                />
              ))}
            </View>
          ) : null}
        </View>

        {overview.error ? <Text style={{ color: semanticColor(theme, "failed") }}>{overview.error}</Text> : null}
        {peerProblems.map((problem) => (
          <Text key={problem.host} style={{ color: semanticColor(theme, "waiting") }}>{problem.text}</Text>
        ))}
        {showLoading ? <Text style={{ color: theme.colors.foregroundMuted }}>{t("common.loading")}</Text> : null}

        {needs.length > 0 ? (
          <Raised style={{ gap: 8 }}>
            <SectionTitle theme={theme} icon="CircleDot" iconColor={semanticColor(theme, "waiting")} title={t("cards.section.needsYou")} count={needs.length} />
            <View style={{ borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}>
              {needs.map(({ run, gate }, index) => (
                <NeedsYouRow key={`${hostKey(run)}:${needsYouRowKey(run.id, gate.id)}`} allRuns={runs} theme={theme} run={run} gate={gate} first={index === 0} workspace={names.get(run.workspaceId) ?? run.workspaceId} hostLabel={hostOf(run)?.label ?? props.host.label} showHost={showHost} compact={layout.compact} onOpenWorkspace={onOpenWorkspace} onOpenAgent={onOpenAgent} />
              ))}
            </View>
          </Raised>
        ) : null}

        {waiting.length > 0 ? (
          <Raised style={{ gap: 8 }}>
            <SectionTitle theme={theme} icon="Clock" iconColor={theme.colors.foregroundMuted} title={t("cards.section.waiting")} count={waiting.length} description={t("cards.section.waitingHint")} />
            <View style={{ borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}>
              {waiting.map(({ run, gate }, index) => (
                <WaitingRow key={`${hostKey(run)}:${needsYouRowKey(run.id, gate.id)}`} theme={theme} run={run} gate={gate} first={index === 0} workspace={names.get(run.workspaceId) ?? run.workspaceId} hostLabel={hostOf(run)?.label ?? props.host.label} showHost={showHost} compact={layout.compact} onOpenWorkspace={onOpenWorkspace} onOpenAgent={onOpenAgent} />
              ))}
            </View>
          </Raised>
        ) : null}

        {deferred.length > 0 ? <DeferredLaunchRows theme={theme} launches={deferred} showHost={showHost} /> : null}

        {reservations.length > 0 ? (
          <LaunchReservations
            theme={theme}
            launches={reservations}
            showHost={showHost}
            onOpenWorkspace={onOpenWorkspace}
            onOpenAgent={onOpenAgent}
          />
        ) : null}

        {/* Earlier groups stack above later ones, so a group's sort menu is not covered by the groups below it. */}
        {grouped
          ? sections.map((section, sectionIndex) => {
              const open = !collapsedProjects.has(section.id);
              return (
                <View key={section.id} style={{ gap: 12, zIndex: sections.length - sectionIndex }}>
                  <ProjectHeader
                    theme={theme}
                    label={section.label}
                    counts={section.counts}
                    open={open}
                    onPress={() =>
                      setCollapsedProjects((current) => {
                        const next = new Set(current);
                        if (!next.delete(section.id)) next.add(section.id);
                        return next;
                      })
                    }
                  />
                  {open
                    ? section.groups.map((group, index) => (
                        <PlaybookGroup
                          key={group.id}
                          zIndex={section.groups.length - index}
                          theme={theme}
                          compact={layout.compact}
                          runs={group.runs}
                          pipeline={group.pipeline}
                          allRuns={allRuns}
                          expanded={expanded}
                          onToggle={toggleExpanded}
                          names={names}
                          showHost={showHost}
                          onOpenWorkspace={onOpenWorkspace}
                          onOpenAgent={onOpenAgent}
                        />
                      ))
                    : null}
                </View>
              );
            })
          : groups.map((group, index) => (
          <PlaybookGroup
            key={group.id}
            zIndex={groups.length - index}
            theme={theme}
            compact={layout.compact}
            runs={group.runs}
            pipeline={group.pipeline}
            allRuns={allRuns}
            expanded={expanded}
            onToggle={toggleExpanded}
            names={names}
            showHost={showHost}
            onOpenWorkspace={onOpenWorkspace}
            onOpenAgent={onOpenAgent}
          />
        ))}

        {loaded && groups.length === 0 && deferred.length === 0 ? (
          <View style={{ alignItems: "center", gap: 8, paddingVertical: 32 }}>
            <Icon name="Workflow" size={28} color={theme.colors.foregroundMuted} />
            {allRuns.length === 0 ? (
              <>
                <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600", textAlign: "center" }}>{t("cards.empty.noRuns")}</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center", maxWidth: 340 }}>
                  {t("cards.empty.noRunsHint")}
                </Text>
                <Button
                  theme={theme}
                  label={t("empty.readGuide")}
                  accessibilityLabel={t("empty.readGuideLabel")}
                  onPress={() =>
                    void openExternalUrl(GETTING_STARTED_URL).catch((error: unknown) =>
                      toast.error(error instanceof Error ? error.message : String(error)),
                    )
                  }
                />
              </>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>
                {showDone ? t("cards.empty.noRunsShort") : t("cards.empty.nothingRunning")}
              </Text>
            )}
          </View>
        ) : null}
          </>
        )}
      </ScrollView>
      </View>
      {runForm && runnableProjects.length > 0 ? (
        <OverviewRunForm
          theme={theme}
          projects={runnableProjects}
          playbooksOf={runnableOf}
          initial={defaultProject(runnableProjects, project)}
          compact={layout.compact}
          onClose={() => setRunForm(false)}
          onStarted={() => {
            setRunForm(false);
            store.refresh();
            void queryClient.invalidateQueries({ queryKey: ["playbooks"] });
          }}
        />
      ) : null}
    </View>
    </HostRefreshContext.Provider>
    </StoreContext.Provider>
  );
}

interface ChipInfo {
  id: string;
  label: string;
  needsYou: number;
}

/** One chip per distinct key among these runs, with the gates pending in its runs, sorted by label. */
function chipsOf(runs: RunSummary[], key: (run: RunSummary) => string, label: (run: RunSummary) => string): ChipInfo[] {
  const chips = new Map<string, ChipInfo>();
  for (const run of runs) {
    const id = key(run);
    const chip = chips.get(id) ?? { id, label: label(run), needsYou: 0 };
    chip.needsYou += run.gates.filter(needsReview).length;
    chips.set(id, chip);
  }
  return [...chips.values()].sort((a, b) => a.label.localeCompare(b.label));
}

function tabLabel(t: (key: "cards.tabs.runs" | "cards.tabs.analytics" | "quota.tab" | "offHours.tab" | "cards.tabs.profiles") => string, tab: PanelTab): string {
  switch (tab) {
    case "runs": return t("cards.tabs.runs");
    case "analytics": return t("cards.tabs.analytics");
    case "quota": return t("quota.tab");
    case "offHours": return t("offHours.tab");
    default: return t("cards.tabs.profiles");
  }
}

/** Runs, the tabs added with "+", and the "+" menu: every tab with a check mark while it is shown; picking one shows or hides it (Runs and the tab being shown cannot be hidden). Each tab has an icon; the selected one is bold with an accent underline on a full-width divider. The menu floats above the bar, so opening it moves nothing; the tabs scroll sideways when they do not fit. */
function TabBar(props: { theme: Theme; compact: boolean; open: PanelTab[]; selected: PanelTab; onSelect(tab: PanelTab): void; onToggle(tab: PanelTab): void }) {
  const { theme, compact, selected } = props;
  const { t } = useTranslation(messages);
  const [menu, setMenu] = useState(false);
  const state = { open: props.open, selected };
  const shown = visibleTabs(props.open);
  // Esc closes the menu (the document listener exists on the web only).
  useEffect(() => {
    if (!menu) return;
    const doc = (globalThis as { document?: { addEventListener(type: string, fn: (event: { key: string }) => void): void; removeEventListener(type: string, fn: (event: { key: string }) => void): void } }).document;
    if (!doc) return;
    const onKey = (event: { key: string }) => {
      if (event.key === "Escape") setMenu(false);
    };
    doc.addEventListener("keydown", onKey);
    return () => doc.removeEventListener("keydown", onKey);
  }, [menu]);
  return (
    <View style={{ marginTop: HEADER.rowGap, paddingLeft: headerPad(compact), borderBottomWidth: TABS.divider, borderBottomColor: theme.colors.border, zIndex: 40 }}>
      <View style={{ flexDirection: "row", alignItems: "stretch" }}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, flexShrink: 1 }} contentContainerStyle={{ columnGap: TABS.gap }}>
          <View accessibilityRole="tablist" style={{ flexDirection: "row", columnGap: TABS.gap }}>
            {shown.map((id) => (
              <Tab key={id} theme={theme} icon={TAB_ICONS[id]} label={tabLabel(t, id)} selected={selected === id} compact={compact} onPress={() => props.onSelect(id)} />
            ))}
          </View>
        </ScrollView>
        <View style={{ position: "relative", justifyContent: "center", paddingLeft: 8 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cards.tabs.add")}
            accessibilityState={{ expanded: menu }}
            hitSlop={8}
            onPress={() => setMenu(!menu)}
            style={{ paddingVertical: 6, paddingHorizontal: 4 }}
          >
            <Icon name="Plus" size={TABS.icon} color={theme.colors.foregroundMuted} />
          </Pressable>
          {menu ? (
            <>
              {/* Outside click: a transparent layer over the screen, under the menu. It takes no room in the bar. */}
              <Pressable accessible={false} onPress={() => setMenu(false)} style={{ position: "absolute", top: -4000, bottom: -4000, left: -4000, right: -4000, zIndex: 90 }} />
              <View accessibilityRole="menu" style={{ position: "absolute", top: "100%", left: 0, zIndex: 100, minWidth: 200, padding: 4, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface2, elevation: 6 }}>
                {PANEL_TABS.map((id) => {
                  const checked = shown.includes(id);
                  const locked = !canToggleTab(state, id);
                  return (
                    <Pressable
                      key={id}
                      accessibilityRole="menuitem"
                      accessibilityLabel={tabLabel(t, id)}
                      accessibilityHint={locked ? t("cards.tabs.inUse") : undefined}
                      accessibilityState={{ checked, disabled: locked }}
                      disabled={locked}
                      onPress={() => props.onToggle(id)}
                      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6, opacity: locked ? 0.55 : 1 }}
                    >
                      <View style={{ width: TABS.icon, alignItems: "center" }}>{checked ? <Icon name="Check" size={TABS.icon} color={theme.colors.accent} /> : null}</View>
                      <Icon name={TAB_ICONS[id]} size={TABS.icon} color={theme.colors.foregroundMuted} />
                      <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{tabLabel(t, id)}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function Tab(props: { theme: Theme; icon: string; label: string; selected: boolean; compact: boolean; onPress(): void }) {
  const { theme, selected } = props;
  const showLabel = tabParts({ compact: props.compact, selected }).label;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", paddingVertical: TABS.padY, paddingHorizontal: TABS.padX, borderBottomWidth: TABS.underline, borderBottomColor: selected ? theme.colors.accent : "transparent" }}>
      <Pressable
        accessibilityRole="tab"
        accessibilityLabel={props.label}
        accessibilityState={{ selected }}
        onPress={props.onPress}
        style={{ flexDirection: "row", alignItems: "center", gap: TABS.iconGap }}
      >
        <Icon name={props.icon} size={TABS.icon} color={selected ? theme.colors.accent : theme.colors.foregroundMuted} />
        {showLabel ? <Text numberOfLines={1} style={{ color: selected ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: TABS.labelSize, fontWeight: "600" }}>{props.label}</Text> : null}
      </Pressable>
    </View>
  );
}

function Chip(props: { theme: Theme; label: string; selected: boolean; onPress(): void; count?: number; icon?: string; small?: boolean }) {
  const { theme, selected } = props;
  const { t } = useTranslation(messages);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={props.count ? t("cards.chip.needsYou", { label: props.label, count: props.count }) : props.label}
      onPress={props.onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: selected ? theme.colors.foregroundMuted : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        paddingHorizontal: props.small ? 9 : 11,
        paddingVertical: props.small ? 3 : 5,
      }}
    >
      {props.icon ? <Icon name={props.icon} size={12} color={theme.colors.foreground} /> : null}
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{props.label}</Text>
      {props.count ? <Badge theme={theme} count={props.count} /> : null}
    </Pressable>
  );
}

/** Which hosts the Runs view covers: every configured host by default, or the checked ones. */
function HostMenu(props: {
  theme: Theme;
  hosts: readonly { serverId: string; label: string; status: string }[];
  selected: readonly string[];
  onToggle(serverId: string): void;
  onAll(): void;
}) {
  const { theme } = props;
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const all = props.hosts.length > 0 && props.hosts.every((host) => props.selected.includes(host.serverId));
  return (
    <View style={{ position: "relative" }}>
      <Chip
        theme={theme}
        label={all ? t("cards.host.all") : t("cards.host.chip", { selected: props.selected.length, total: props.hosts.length })}
        icon="Monitor"
        selected={!all}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <View
          accessibilityRole="menu"
          style={{ position: "absolute", top: 32, left: 0, zIndex: 100, minWidth: 240, padding: 4, borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface2, elevation: 6 }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingHorizontal: 10, paddingVertical: 6 }}>{t("cards.host.title")}</Text>
          <Pressable
            accessibilityRole="menuitem"
            accessibilityState={{ checked: all }}
            accessibilityLabel={t("cards.host.all")}
            onPress={() => props.onAll()}
            style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 6 }}
          >
            <View style={{ width: 14 }}>{all ? <Icon name="Check" size={13} color={theme.colors.accent} /> : null}</View>
            <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}>{t("cards.host.all")}</Text>
          </Pressable>
          {props.hosts.map((host) => {
            const checked = props.selected.includes(host.serverId);
            const online = host.status === "online";
            return (
              <Pressable
                key={host.serverId}
                accessibilityRole="menuitem"
                accessibilityState={{ checked }}
                accessibilityLabel={t("cards.host.toggle", { host: host.label })}
                onPress={() => props.onToggle(host.serverId)}
                style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 6 }}
              >
                <View style={{ width: 14 }}>{checked ? <Icon name="Check" size={13} color={theme.colors.accent} /> : null}</View>
                <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: online ? theme.colors.statusSuccess : theme.colors.foregroundMuted }} />
                <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: 13 }}>{host.label}</Text>
                {!online ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("cards.host.offline")}</Text> : null}
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

function SectionTitle(props: { theme: Theme; title: string; count?: number; icon?: string; iconColor?: string; description?: string; extra?: string; extraColor?: string }) {
  const { theme } = props;
  return (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
      {props.icon ? <Icon name={props.icon} size={14} color={props.iconColor ?? theme.colors.foregroundMuted} /> : null}
      <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700" }}>
        {props.title}
      </Text>
      {props.count === undefined ? null : <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>{props.count}</Text>}
      {props.description ? (
        <Text numberOfLines={1} style={{ flexShrink: 1, color: theme.colors.foregroundMuted, fontSize: 13 }}>
          {props.description}
        </Text>
      ) : null}
      {props.extra ? <Text style={{ color: props.extraColor ?? theme.colors.foregroundMuted, fontSize: 12 }}>{props.extra}</Text> : null}
    </View>
  );
}

/** A pending gate: what it asks, where it is, and Review, which opens the gate's choices in place. */
function NeedsYouRow(props: {
  theme: Theme;
  allRuns: RunSummary[];
  run: RunSummary;
  gate: Gate;
  first: boolean;
  workspace: string;
  hostLabel: string;
  showHost: boolean;
  compact: boolean;
  onOpenWorkspace?: (workspaceId: string, host?: HostRef) => void;
  onOpenAgent?: (agentId: string, host?: HostRef) => void;
}) {
  const { theme, run, gate } = props;
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const [deferring, setDeferring] = useState(false);
  const refresh = useStoreRefresh();
  const remote = isRemote(run);
  const warning = semanticColor(theme, "waiting");
  const summary = gateText(gate).summary.split("\n")[0] || t("cards.gate.isWaiting", { step: stepTitleOf(run.playbook, gate.stepId) });
  return (
    <Raised style={{ borderTopWidth: props.first ? 0 : 1, borderTopColor: theme.colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 10 }}>
        {props.compact ? null : (
          <View style={{ width: 92, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <ToneIcon tone="waiting" color={warning} />
            <Text style={{ color: warning, fontSize: 12, fontWeight: "600" }}>{gateKindLabel(t, gate)}</Text>
          </View>
        )}
        <View style={{ flex: 1, gap: 2 }}>
          <Text numberOfLines={open ? undefined : 1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
            {summary} <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{shortId(run)}</Text>
          </Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {run.playbook.title} › {stepTitleOf(run.playbook, gate.stepId)} · {props.workspace} · {runTitle(t, run)}{props.showHost ? ` · ${props.hostLabel}` : ""}
          </Text>
        </View>
        {props.compact ? null : <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{ago(t, gate.requestedAt)}</Text>}
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={t(open ? "cards.row.closeLabel" : "cards.row.reviewLabel", { summary })}
          onPress={() => setOpen(!open)}
          style={{ borderRadius: 7, paddingHorizontal: 12, paddingVertical: 6, backgroundColor: open ? theme.colors.surface2 : theme.colors.accent }}
        >
          <Text style={{ color: open ? theme.colors.foreground : theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{t(open ? "cards.row.close" : "cards.row.review")}</Text>
        </Pressable>
        <RunActions theme={theme} run={run} workspace={props.workspace} compact={props.compact} onOpenAgent={props.onOpenAgent} onOpenWorkspace={props.onOpenWorkspace} />
      </View>
      {open ? (
        <View style={{ paddingHorizontal: 12, paddingBottom: 12, paddingLeft: props.compact ? 12 : 116, maxWidth: 760 }}>
          {remote ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("cards.host.remoteGate", { host: props.hostLabel })}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {props.onOpenWorkspace ? <Button theme={theme} label={t("cards.host.openWorkspace")} onPress={() => props.onOpenWorkspace!(run.workspaceId, hostOf(run))} /> : null}
                {props.onOpenAgent && run.managerAgentId ? <Button theme={theme} label={t("cards.host.openManager")} onPress={() => props.onOpenAgent!(run.managerAgentId, hostOf(run))} /> : null}
              </View>
            </View>
          ) : (
            <>
              <GateActions theme={theme} run={run} gate={gate} hostLabel={props.hostLabel} onDecided={refresh} />
              {gate.kind === "permission" ? null : (
                <View style={{ gap: 8, marginTop: 10 }}>
                  <Pressable accessibilityRole="button" accessibilityState={{ expanded: deferring }} accessibilityLabel={t("cards.row.deferLabel")} onPress={() => setDeferring(!deferring)} style={{ alignSelf: "flex-start", borderRadius: 7, borderWidth: 1, borderColor: theme.colors.border, paddingHorizontal: 12, paddingVertical: 6 }}>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{deferring ? t("cards.row.cancelDefer") : t("cards.row.defer")}</Text>
                  </Pressable>
                  {deferring ? <DeferForm theme={theme} run={run} gate={gate} hostLabel={props.hostLabel} others={props.allRuns} onDone={() => { setDeferring(false); setOpen(false); refresh(); }} /> : null}
                </View>
              )}
            </>
          )}
        </View>
      ) : null}
    </Raised>
  );
}

/** A deferred gate: why it waits and for what (tracked by the plugin, or by hand), Bring back, and Decide (the gate can still be decided). */
function WaitingRow(props: {
  theme: Theme;
  run: RunSummary;
  gate: Gate;
  first: boolean;
  workspace: string;
  hostLabel: string;
  showHost: boolean;
  compact: boolean;
  onOpenWorkspace?: (workspaceId: string, host?: HostRef) => void;
  onOpenAgent?: (agentId: string, host?: HostRef) => void;
}) {
  const { theme, run, gate } = props;
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const refresh = useStoreRefresh();
  const remote = isRemote(run);
  const summary = gateText(gate).summary.split("\n")[0] || t("cards.gate.isWaiting", { step: stepTitleOf(run.playbook, gate.stepId) });
  return (
    <Raised style={{ borderTopWidth: props.first ? 0 : 1, borderTopColor: theme.colors.border }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 10 }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text numberOfLines={open ? undefined : 1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
            {summary} <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{shortId(run)}</Text>
          </Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {run.playbook.title} › {stepTitleOf(run.playbook, gate.stepId)} · {props.workspace} · {runTitle(t, run)}{props.showHost ? ` · ${props.hostLabel}` : ""}
          </Text>
          <WaitingInfo theme={theme} gate={gate} />
        </View>
        {!remote ? <BringBack theme={theme} run={run} gate={gate} hostLabel={props.hostLabel} /> : null}
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={t(open ? "cards.row.closeLabel" : "cards.row.decideLabel", { summary })} onPress={() => setOpen(!open)} style={{ borderRadius: 7, paddingHorizontal: 12, paddingVertical: 6, backgroundColor: theme.colors.surface2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>{t(open ? "cards.row.close" : "cards.row.decide")}</Text>
        </Pressable>
        <RunActions theme={theme} run={run} workspace={props.workspace} compact={props.compact} onOpenAgent={props.onOpenAgent} onOpenWorkspace={props.onOpenWorkspace} />
      </View>
      {open ? (
        <View style={{ paddingHorizontal: 12, paddingBottom: 12, maxWidth: 760 }}>
          {remote ? (
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("cards.host.remoteGate", { host: props.hostLabel })}</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {props.onOpenWorkspace ? <Button theme={theme} label={t("cards.host.openWorkspace")} onPress={() => props.onOpenWorkspace!(run.workspaceId, hostOf(run))} /> : null}
                {props.onOpenAgent && run.managerAgentId ? <Button theme={theme} label={t("cards.host.openManager")} onPress={() => props.onOpenAgent!(run.managerAgentId, hostOf(run))} /> : null}
              </View>
            </View>
          ) : (
            <GateActions theme={theme} run={run} gate={gate} hostLabel={props.hostLabel} onDecided={refresh} />
          )}
        </View>
      ) : null}
    </Raised>
  );
}

const TITLE_WIDTH = "38%";

type SortKey = "updated" | "started" | "status" | "progress";

const SORT_KEYS: readonly SortKey[] = ["updated", "started", "status", "progress"];


/** Runs in the chosen order; ties go to the most recent activity. */
function sortRuns(t: T, locale: string, runs: RunSummary[], key: SortKey): RunSummary[] {
  const byUpdate = (a: RunSummary, b: RunSummary) => b.updatedAt.localeCompare(a.updatedAt);
  const facts = new Map(runs.map((run) => [run.id, progress(t, locale, run)]));
  const compare = (a: RunSummary, b: RunSummary): number => {
    switch (key) {
      case "started":
        return b.createdAt.localeCompare(a.createdAt);
      case "status":
        return TONE_RANK[facts.get(a.id)!.tone] - TONE_RANK[facts.get(b.id)!.tone];
      case "progress": {
        // Share of the line covered, so runs of an edited playbook with more or fewer steps compare fairly.
        const share = (run: RunSummary) => facts.get(run.id)!.position / Math.max(1, mainSteps(run).length);
        return share(b) - share(a);
      }
      default:
        return 0;
    }
  };
  return [...runs].sort((a, b) => compare(a, b) || byUpdate(a, b));
}

/** "Runs" with the sort of this playbook's rows: a button that opens the choices below it. */
function SortHeading(props: { theme: Theme; label?: string; value: SortKey; onChange(key: SortKey): void }) {
  const { t } = useTranslation(messages);
  const options = SORT_KEYS.map((key) => ({ key, label: t(`cards.runSort.${key}.label`), hint: t(`cards.runSort.${key}.hint`) }));
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, zIndex: 10 }}>
      <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600", textTransform: "uppercase", letterSpacing: 0.4 }}>{props.label ?? t("cards.group.runs")}</Text>
      <SortMenu theme={props.theme} ariaLabel={(current) => t("cards.sortLabel.runs", { current })} options={options} value={props.value} onChange={props.onChange} />
    </View>
  );
}

/** A button naming the current sort that opens the choices below it (`outline`: the bordered header style, menu to the right edge). */
function SortMenu<K extends string>(props: {
  theme: Theme;
  ariaLabel: (current: string) => string;
  options: ReadonlyArray<{ key: K; label: string; hint: string }>;
  value: K;
  outline?: boolean;
  align?: "left" | "right";
  onChange(key: K): void;
}) {
  const { theme, value } = props;
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<K | null>(null);
  const current = props.options.find((sort) => sort.key === value)!;
  const outline = props.outline === true;
  return (
    <View>
      <View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={props.ariaLabel(current.label)}
          accessibilityState={{ expanded: open }}
          hitSlop={outline ? 8 : undefined}
          onPress={() => setOpen(!open)}
          style={
            outline
              ? { flexDirection: "row", alignItems: "center", gap: 6, borderRadius: 8, borderWidth: 1, borderColor: open ? theme.colors.foregroundMuted : theme.colors.border, paddingHorizontal: 10, paddingVertical: 6 }
              : { flexDirection: "row", alignItems: "center", gap: 3, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, backgroundColor: open ? theme.colors.surface2 : "transparent" }
          }
        >
          <Icon name="ArrowDownUp" size={outline ? 16 : 11} color={theme.colors.foregroundMuted} />
          <Text style={{ color: outline ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: outline ? 12 : 11, fontWeight: outline ? "600" : "400" }}>{current.label}</Text>
          <Icon name={open ? "ChevronUp" : "ChevronDown"} size={outline ? 14 : 11} color={theme.colors.foregroundMuted} />
        </Pressable>
        {open ? (
          <View
            accessibilityRole="menu"
            style={{
              position: "absolute",
              top: outline ? 36 : 24,
              ...(props.align === "right" ? { right: 0 } : { left: 0 }),
              zIndex: 20,
              minWidth: 220,
              padding: 4,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              elevation: 6,
            }}
          >
            {props.options.map((sort) => (
              <Pressable
                key={sort.key}
                accessibilityRole="menuitem"
                accessibilityState={{ selected: sort.key === value }}
                onPress={() => {
                  setOpen(false);
                  props.onChange(sort.key);
                }}
                onHoverIn={() => setHover(sort.key)}
                onHoverOut={() => setHover((key) => (key === sort.key ? null : key))}
                style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 6, backgroundColor: hover === sort.key ? theme.colors.surface1 : "transparent" }}
              >
                <View style={{ width: 13 }}>{sort.key === value ? <Icon name="Check" size={13} color={theme.colors.accent} /> : null}</View>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{sort.label}</Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{sort.hint}</Text>
                </View>
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** A project's collapsible header: its label, then what is running, waiting and failed in it (blocked on a human in amber, waiting on dependencies teal). */
function ProjectHeader(props: { theme: Theme; label: string; counts: ProjectCounts; open: boolean; onPress(): void }) {
  const { t } = useTranslation(messages);
  const { theme, counts } = props;
  const parts = [
    { key: "needsYou", count: counts.needsYou, tone: "waiting" as const, text: t("cards.byProject.needsYou", { count: counts.needsYou }) },
    { key: "waiting", count: counts.waiting, tone: "dependency" as const, text: t("cards.byProject.waiting", { count: counts.waiting }) },
    { key: "running", count: counts.running, tone: "running" as const, text: t("cards.byProject.running", { count: counts.running }) },
    { key: "failed", count: counts.failed, tone: "failed" as const, text: t("cards.byProject.failed", { count: counts.failed }) },
    { key: "canceled", count: counts.canceled, tone: "canceled" as const, text: t("cards.byProject.canceled", { count: counts.canceled }) },
  ].filter((part) => part.count > 0);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${props.label}: ${t(props.open ? "cards.byProject.collapse" : "cards.byProject.expand")}`}
      accessibilityState={{ expanded: props.open }}
      onPress={props.onPress}
      style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingBottom: 6, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}
    >
      <Icon name={props.open ? "ChevronDown" : "ChevronRight"} size={16} color={theme.colors.foregroundMuted} />
      <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 17, fontWeight: "700" }}>
        {props.label}
      </Text>
      {parts.map((part) => (
        <Text key={part.key} style={{ color: semanticColor(theme, part.tone), fontSize: 13, fontWeight: "600" }}>
          {part.text}
        </Text>
      ))}
    </Pressable>
  );
}

function DeferredLaunchRows({ theme, launches, showHost }: {
  theme: Theme;
  launches: HostedLaunch[];
  showHost: boolean;
}) {
  const { t } = useTranslation(messages);
  const dismiss = useRpc(dismissLaunchRpc);
  const refresh = useStoreRefresh();
  const toast = useToast();

  return (
    <View style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8 }}>
      {launches.map((launch, index) => {
        const { runId, playbook, deferred, blockers } = launch;
        const remote = isRemote(launch);
        const hostLabel = hostOf(launch)?.label;
        return (
        <View key={hostKey(launch, runId)} style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, padding: 12, borderTopWidth: index ? 1 : 0, borderColor: theme.colors.border }}>
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{playbook}{showHost && hostLabel ? ` · ${hostLabel}` : ""}</Text>
            <Text selectable style={{ color: theme.colors.foregroundMuted }}>
              {deferred === "blocked" ? t("cards.launch.blocked") : t("cards.launch.deferred")} · {runId}
            </Text>
            {blockers.map(({ ref, detail }, index) => (
              <Text key={index} selectable style={{ color: theme.colors.foregroundMuted }}>{ref} · {detail}</Text>
            ))}
          </View>
          {!remote ? (
            <Button theme={theme} label={t("cards.launch.dismiss")} onPress={() => {
              void dismiss({ runId }).then(refresh)
                .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
            }} />
          ) : null}
        </View>
        );
      })}
    </View>
  );
}

function LaunchReservations({ theme, launches, showHost, onOpenWorkspace, onOpenAgent }: {
  theme: Theme;
  launches: HostedLaunch[];
  showHost: boolean;
  onOpenWorkspace?: (workspaceId: string, host?: HostRef) => void;
  onOpenAgent?: (agentId: string, host?: HostRef) => void;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const dismiss = useRpc(dismissLaunchRpc);
  const refresh = useStoreRefresh();
  const [open, setOpen] = useState(false);
  const title = t("cards.launch.reservations", { count: launches.length });
  const row = { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingVertical: 8 } as const;
  const playbookColumn = { width: 155 };
  const idColumn = { width: 110 };
  const statusColumn = { flex: 1, minWidth: 200 };
  const { fontScale } = useWindowDimensions();
  const actionsColumn = { width: 600 * Math.max(1, fontScale) };
  const tableMinWidth = playbookColumn.width + idColumn.width + statusColumn.minWidth + actionsColumn.width + row.gap * 3 + row.paddingHorizontal * 2;
  const heading = { color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "700" } as const;
  const body = { color: theme.colors.foreground, fontSize: 13 };

  return (
    <View style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, overflow: "hidden" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={{ ...row, backgroundColor: theme.colors.surface1 }}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
        <Text style={{ ...body, fontWeight: "600" }}>{title}</Text>
      </Pressable>
      {open ? (
        <ScrollView horizontal contentContainerStyle={{ flexGrow: 1 }}>
          <View role="table" accessibilityLabel={title} style={{ flexGrow: 1, minWidth: tableMinWidth }}>
            <View role="row" style={row}>
              <Text role="columnheader" style={[heading, playbookColumn]}>{t("cards.launch.playbook")}</Text>
              <Text role="columnheader" style={[heading, idColumn]}>{t("cards.launch.runId")}</Text>
              <Text role="columnheader" style={[heading, statusColumn]}>{t("cards.launch.status")}</Text>
              <Text role="columnheader" style={[heading, actionsColumn]}>{t("cards.launch.actions")}</Text>
            </View>
            {launches.map((launch) => {
              const { runId, playbook, error, waiting, workspaceId, managerAgentId, dismissible } = launch;
              const remote = isRemote(launch);
              const hostLabel = hostOf(launch)?.label;
              return (
              <View role="row" key={hostKey(launch, runId)} style={{ ...row, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                <Text role="cell" style={[body, playbookColumn]}>{playbook}{showHost && hostLabel ? ` · ${hostLabel}` : ""}</Text>
                <Text role="cell" selectable style={[body, idColumn]}>{runId}</Text>
                <Text role="cell" selectable style={[body, statusColumn, { color: error ? semanticColor(theme, "failed") : theme.colors.foregroundMuted }]}>
                  {error ?? t(waiting ? "cards.launch.permission" : "cards.launch.starting")}
                </Text>
                <View role="cell" style={{ ...actionsColumn, flexDirection: "row", flexWrap: "nowrap", gap: 4 }}>
                  <Button theme={theme} label={t("cards.run.copyId")} onPress={() => {
                    void copyText(runId).then(
                      () => toast.show(t("cards.run.copied", { id: runId }), { variant: "success" }),
                      (error: unknown) => toast.error(error instanceof Error ? error.message : t("cards.run.copyFailed")),
                    );
                  }} />
                  {workspaceId && onOpenWorkspace ? (
                    <Button theme={theme} label={t("cards.launch.openWorkspace")} onPress={() => onOpenWorkspace(workspaceId, hostOf(launch))} />
                  ) : null}
                  {dismissible && !remote ? (
                    <Button theme={theme} label={t("cards.launch.dismiss")} onPress={() => {
                      void dismiss({ runId }).then(refresh)
                        .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
                    }} />
                  ) : null}
                  {managerAgentId && onOpenAgent ? (
                    <Button theme={theme} label={t("cards.launch.openManager")} onPress={() => onOpenAgent(managerAgentId, hostOf(launch))} />
                  ) : null}
                </View>
              </View>
              );
            })}
          </View>
        </ScrollView>
      ) : null}
    </View>
  );
}

/** The runs of one playbook: column labels for its steps, then one row with a progression line per run. */
function PlaybookGroup(props: {
  zIndex: number;
  theme: Theme;
  compact: boolean;
  runs: RunSummary[];
  /** A singleton's active pipeline: shown as its stages, its batches as the rows. */
  pipeline?: RunSummary | undefined;
  allRuns: RunSummary[];
  /** What the user unfolded: a playbook and its blocks are collapsed until then. */
  expanded: Expanded;
  onToggle(kind: keyof Expanded, key: string): void;
  names: Map<string, string>;
  showHost: boolean;
  onOpenWorkspace?: (workspaceId: string, host?: HostRef) => void;
  onOpenAgent?: (agentId: string, host?: HostRef) => void;
}) {
  const { t, locale } = useTranslation(messages);
  const [sort, setSort] = useState<SortKey>("updated");
  // Batches of different stages have different steps: each row shows its own columns.
  const compact = props.compact || Boolean(props.pipeline);
  const theme = props.theme;
  // The most recently updated run's definition gives the columns (runs come in that order);
  // older runs of an edited playbook keep their own steps.
  const playbook = props.pipeline?.playbook ?? props.runs[0]!.playbook;
  const rows = useMemo(() => props.runs.filter((run) => !isPipeline(run)), [props.runs]);
  const [mobileOpen, setMobileOpen] = useState<boolean | null>(null);
  const expanded = props.expanded.playbooks.includes(playbook.id);
  const hasFailed = rows.some((run) => run.status === "failed" && !isActive(run));
  const open = props.compact ? mobileOpen ?? (expanded || hasFailed) : expanded;
  const openBlocks = useMemo(() => expandedBlocksOf(props.expanded, playbook.id), [props.expanded, playbook.id]);
  const shape = useMemo(() => {
    const steps = rows[0] ? mainSteps(rows[0]) : [];
    const blocks = rows[0] ? blocksOf(rows[0].playbook, steps) : [];
    return { blocks, ...columnsOf(steps, blocks, openBlocks) };
  }, [rows, openBlocks]);
  const columns = [...shape.columns.map((column) => column.label), t("cards.status.done")];
  const tints = shape.columns.map((column) => (column.block ? stateTint(theme, columnState(rows, column)) : undefined));
  const stepTints = openStepTones(rows, shape.columns, shape.blocks, openBlocks).map((tone) => stepTint(theme, tone));
  const summary = useMemo(() => summarizeGroup(rows, openBlocks), [rows, openBlocks]);
  const toggleBlock = (id: string) => props.onToggle("blocks", blockKey(playbook.id, id));
  const runs = useMemo(() => sortRuns(t, locale, rows, sort), [t, locale, rows, sort]);
  const runsById = useMemo(() => new Map(props.allRuns.map((run) => [run.id, run])), [props.allRuns]);
  const working = runs.filter((run) => isActive(run) && !isPaused(run) && pendingGates(run).length === 0).length;
  return (
    <Raised style={{ gap: 8, zIndex: props.zIndex }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t(open ? "cards.collapse.collapsePlaybook" : "cards.collapse.expandPlaybook", { title: playbook.title })}
        accessibilityState={{ expanded: open }}
        onPress={() => props.compact ? setMobileOpen(!open) : props.onToggle("playbooks", playbook.id)}
        style={{ gap: 4 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={16} color={theme.colors.foregroundMuted} />
          <View style={{ flex: 1 }}>
            <SectionTitle
              theme={theme}
              title={playbook.title}
              count={props.pipeline ? undefined : runs.length}
              description={compact || !open ? undefined : playbook.description}
              extra={
                !open
                  ? undefined
                  : props.pipeline
                    ? `${openJobsLabel(props.pipeline, t)} · ${t("cards.group.batchesRunning", { count: working })}`
                    : working > 0
                      ? t("cards.group.working", { count: working })
                      : undefined
              }
              extraColor={semanticColor(theme, "running")}
            />
          </View>
        </View>
        {open ? null : <GroupSummaryLine theme={theme} summary={summary} />}
      </Pressable>
      {open && props.pipeline ? <Stages theme={theme} pipeline={props.pipeline} runs={props.allRuns} /> : null}
      {open && shape.blocks.length > 0 ? <BlockChips theme={theme} blocks={shape.blocks} playbookId={playbook.id} columns={shape.columns} tints={tints} openBlocks={openBlocks} onToggle={toggleBlock} /> : null}
      {/* No overflow clipping: the sort menu opens over the rows below. */}
      {open && runs.length > 0 ? (
      <View style={{ borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: theme.colors.border, zIndex: 10 }}>
          <View style={{ width: compact ? undefined : TITLE_WIDTH, flex: compact ? 1 : undefined }}>
            <SortHeading theme={theme} label={props.pipeline ? t("cards.group.batches") : undefined} value={sort} onChange={setSort} />
          </View>
          {compact ? null : (
            <>
              <StepLabels theme={theme} columns={columns} tints={tints} stepTints={stepTints} onPressLabel={(index) => shape.columns[index]?.block && toggleBlock(shape.columns[index]!.block!.id)} />
              <View style={{ width: ACTIONS_WIDTH }} />
            </>
          )}
        </View>
        {runs.map((run, index) => (
          <RunRow
            key={hostKey(run)}
            theme={theme}
            run={run}
            first={index === 0}
            compact={compact}
            workspace={props.names.get(run.workspaceId) ?? run.workspaceId}
            showHost={props.showHost}
            runs={runsById}
            openBlocks={openBlocks}
            onToggleBlock={toggleBlock}
            onOpenWorkspace={props.onOpenWorkspace}
            onOpenAgent={props.onOpenAgent}
          />
        ))}
      </View>
      ) : null}
    </Raised>
  );
}

/** A step's tone in an open block as a colour: its own state's, muted for a skipped step; undefined (the line's own look) for one that has not started or is in no open block. */
function stepTint(theme: Theme, tone: StepTone | undefined): string | undefined {
  return tone === "skipped" ? theme.colors.foregroundMuted : tone ? stateTint(theme, tone) : undefined;
}

/** A state as a colour; undefined for a step that has not started. */
function stateTint(theme: Theme, state: CollapseState): string | undefined {
  switch (state) {
    case "failed":
    case "canceled":
    case "running":
    case "paused":
    case "dependency":
    case "done":
      return semanticColor(theme, state);
    case "waiting":
      return semanticColor(theme, "waiting");
    default:
      return undefined;
  }
}

/** A collapsed playbook's second line: what is in each state (blue running, amber waiting, teal dependency wait, violet paused, green done, red failed), a badge while a gate is open, where it is, and the steps that need a person. */
function GroupSummaryLine(props: { theme: Theme; summary: GroupSummary }) {
  const { t } = useTranslation(messages);
  const { theme, summary } = props;
  const parts = [
    { key: "needsYou", count: summary.needsYou, tone: "waiting" as const, text: t("cards.byProject.needsYou", { count: summary.needsYou }) },
    { key: "queued", count: summary.queued, tone: "waiting" as const, text: t("cards.collapse.queued", { count: summary.queued }) },
    { key: "running", count: summary.running, tone: "running" as const, text: t("cards.byProject.running", { count: summary.running }) },
    { key: "dependency", count: summary.dependency, tone: "dependency" as const, text: t("cards.byProject.waiting", { count: summary.dependency }) },
    { key: "paused", count: summary.paused, tone: "paused" as const, text: t("cards.collapse.paused", { count: summary.paused }) },
    { key: "failed", count: summary.failed, tone: "failed" as const, text: t("cards.byProject.failed", { count: summary.failed }) },
    { key: "canceled", count: summary.canceled, tone: "canceled" as const, text: t("cards.byProject.canceled", { count: summary.canceled }) },
    { key: "done", count: summary.done, tone: "done" as const, text: t("cards.collapse.done", { count: summary.done }) },
  ].filter((part) => part.count > 0);
  const waiting = summary.attention.filter((item) => item.state === "waiting").map((item) => item.title);
  const failed = summary.attention.filter((item) => item.state === "failed").map((item) => item.title);
  const titles = (list: string[]) => list.slice(0, ATTENTION_SHOWN).join(", ") + (list.length > ATTENTION_SHOWN ? ` ${t("cards.collapse.more", { count: list.length - ATTENTION_SHOWN })}` : "");
  const amber = semanticColor(theme, "waiting");
  return (
    <View style={{ gap: 2, paddingLeft: 22 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {summary.needsYou > 0 ? (
          <View style={{ borderRadius: 8, paddingHorizontal: 7, paddingVertical: 1, backgroundColor: withAlpha(amber, 0.2) ?? amber }}>
            <Text style={{ color: amber, fontSize: 11, fontWeight: "700" }}>{t("cards.collapse.gate")}</Text>
          </View>
        ) : null}
        {parts.map((part) => (
          <Text key={part.key} style={{ color: semanticColor(theme, part.tone), fontSize: 12, fontWeight: "600" }}>
            {part.text}
          </Text>
        ))}
        {summary.current ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("cards.collapse.at", { place: summary.current })}</Text> : null}
      </View>
      {waiting.length > 0 ? <Text style={{ color: amber, fontSize: 12 }}>{t("cards.collapse.waitingOn", { titles: titles(waiting) })}</Text> : null}
      {failed.length > 0 ? <Text style={{ color: semanticColor(theme, "failed"), fontSize: 12 }}>{t("cards.collapse.failedAt", { titles: titles(failed) })}</Text> : null}
    </View>
  );
}

/** One chip per block of the playbook: a folded block shows its worst state and unfolds on a click, an unfolded one folds again. */
function BlockChips(props: { theme: Theme; blocks: { id: string; title: string }[]; playbookId: string; columns: Column[]; tints: (string | undefined)[]; openBlocks: ReadonlySet<string>; onToggle(id: string): void }) {
  const { t } = useTranslation(messages);
  const { theme } = props;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("cards.collapse.blocks")}</Text>
      {props.blocks.map((block) => {
        const open = props.openBlocks.has(block.id);
        const tint = props.tints[props.columns.findIndex((column) => column.block?.id === block.id)];
        return (
          <Pressable
            key={block.id}
            accessibilityRole="button"
            accessibilityLabel={t(open ? "cards.collapse.collapseBlock" : "cards.collapse.expandBlock", { title: block.title })}
            accessibilityState={{ expanded: open }}
            onPress={() => props.onToggle(block.id)}
            style={{ flexDirection: "row", alignItems: "center", gap: 3, borderRadius: 8, borderWidth: 1, borderColor: tint ?? theme.colors.border, backgroundColor: open && tint ? (withAlpha(tint, 0.12) ?? undefined) : undefined, paddingHorizontal: 7, paddingVertical: 2 }}
          >
            <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={tint ?? theme.colors.foregroundMuted} />
            <Text style={{ color: tint ?? theme.colors.foregroundMuted, fontSize: 11 }}>{block.title}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function at(index: number, total: number): `${number}%` {
  return `${total <= 1 ? 0 : (index / (total - 1)) * 100}%`;
}

function StepLabels(props: { theme: Theme; columns: string[]; /** The colour of a folded block's label (its worst state), by column. */ tints?: (string | undefined)[]; /** The colour of each step of an open block, by column. */ stepTints?: (string | undefined)[]; /** A press on a column's label: a folded block unfolds. */ onPressLabel?: (index: number) => void }) {
  const { theme, columns } = props;
  const [width, setWidth] = useState(0);
  const { rows, labelWidth } = labelLayout(width, columns);
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{ flex: 1, height: ROW_HEIGHT * rows + 1, marginHorizontal: LABEL_WIDTH / 2 }}
    >
      {/* Measured first: nothing is drawn until the width is known, so labels never flash overlapped. */}
      {width > 0
        ? columns.map((label, index) => (
            <Text
              key={`${label}-${index}`}
              numberOfLines={1}
              accessibilityLabel={label}
              onPress={props.tints?.[index] && props.onPressLabel ? () => props.onPressLabel!(index) : undefined}
              style={{
                position: "absolute",
                left: at(index, columns.length),
                top: rows === 2 && index % 2 === 1 ? ROW_HEIGHT : 0,
                width: labelWidth,
                marginLeft: -labelWidth / 2,
                textAlign: "center",
                color: props.tints?.[index] ?? props.stepTints?.[index] ?? theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: props.tints?.[index] || props.stepTints?.[index] ? "600" : "400",
              }}
            >
              {props.tints?.[index] ? `▸ ${label}` : label}
            </Text>
          ))
        : null}
    </View>
  );
}

function RunRow(props: {
  theme: Theme;
  run: RunSummary;
  first: boolean;
  compact: boolean;
  workspace: string;
  showHost: boolean;
  /** Every run, to draw the lanes of a fan-out from its children's own progress. */
  runs: Map<string, RunSummary>;
  /** The playbook's unfolded blocks: the others are one column each. */
  openBlocks: ReadonlySet<string>;
  onToggleBlock(id: string): void;
  onOpenWorkspace?: (workspaceId: string, host?: HostRef) => void;
  onOpenAgent?: (agentId: string, host?: HostRef) => void;
}) {
  const { theme, run, compact } = props;
  const toast = useToast();
  const { t, locale } = useTranslation(messages);
  const state = progress(t, locale, run);
  const history = useMemo(() => [...props.runs.values()].map(slowView), [props.runs]);
  const slow = useSlowSteps(slowView(run), history);
  const slowIds = Object.keys(slow);
  const shape = useMemo(() => {
    const steps = mainSteps(run);
    const blocks = blocksOf(run.playbook, steps);
    return { blocks, ...columnsOf(steps, blocks, props.openBlocks) };
  }, [run, props.openBlocks]);
  const columns = [...shape.columns.map((column) => column.label), t("cards.status.done")];
  const tints = shape.columns.map((column) => (column.block ? stateTint(theme, columnState([run], column)) : undefined));
  const stepTints = openStepTones([run], shape.columns, shape.blocks, props.openBlocks).map((tone) => stepTint(theme, tone));
  // The line is drawn on the folded columns: a folded block holds the marks of the steps inside it.
  const doneColumn = shape.columns.length;
  const { color, position, marks } = runLine(theme, state.tone, shape.columnOfStep, doneColumn, state.position, state.marks);
  const markSeen = useRpc(markRunSeenRpc);
  const refresh = useStoreRefresh();
  /** Opening a finished run from here marks it seen: a green done run turns grey. */
  const opened = () => {
    // Another host's run stays read-only: opening its workspace never marks it seen here.
    if (isRemote(run) || isActive(run) || run.seenAt) return;
    void markSeen({ runId: run.id })
      .then(refresh)
      .catch((error: unknown) => console.error("[playbooks] mark seen failed", error));
  };
  // A pipeline has no manager.
  const openWorkspace = props.onOpenWorkspace && run.workspaceId
    ? () => {
        opened();
        props.onOpenWorkspace!(run.workspaceId, hostOf(run));
      }
    : undefined;
  const title = (
    <Pressable
      accessibilityRole={openWorkspace ? "button" : undefined}
      accessibilityLabel={t(state.tone === "done" ? "cards.run.labelNotOpened" : "cards.run.label", { title: runTitle(t, run), status: state.status })}
      accessibilityHint={openWorkspace ? t("cards.run.opensWorkspace", { name: props.workspace }) : undefined}
      disabled={!openWorkspace}
      onPress={openWorkspace}
      style={{ width: compact ? undefined : TITLE_WIDTH, flex: compact ? 1 : undefined, flexDirection: "row", gap: 8, paddingRight: 12 }}
    >
      <View style={{ paddingTop: 2 }}>
        <ToneIcon tone={state.tone} color={color} />
      </View>
      <View style={{ flex: 1, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>
          {runTitle(t, run)}
        </Text>
        {slowIds.length > 0 ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }} accessible accessibilityLabel={t("cards.run.slowStep", { id: slowIds[0]!, detail: slowDetail(slow[slowIds[0]!]!) })}>
            <Icon name="TriangleAlert" size={11} color={semanticColor(theme, "waiting")} />
            <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: 11 }}>
              {slowIds[0]}: {slowDetail(slow[slowIds[0]!]!)}
            </Text>
          </View>
        ) : null}
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          <Text
            accessibilityRole="button"
            accessibilityLabel={t("cards.run.copyId")}
            onPress={(event) => {
              event?.stopPropagation?.();
              copyText(run.id).then(
                () => toast.show(t("cards.run.copied", { id: run.id }), { variant: "success" }),
                (error: unknown) => toast.error(error instanceof Error ? error.message : t("cards.run.copyFailed")),
              );
            }}
            style={{ textDecorationLine: "underline", textDecorationStyle: "dotted" }}
          >
            {shortId(run)}
          </Text>{" "}
          · <Text style={{ color: state.tone === "seen" ? theme.colors.foregroundMuted : color }}>{state.status}</Text> ·{" "}
          {ago(t, run.updatedAt)}
          {props.workspace ? ` · ${props.workspace}` : ""}
          {props.showHost ? ` · ${hostOf(run)?.label ?? ""}` : ""}
          {run.parent ? ` · ${t("cards.run.item", { key: run.parent.key, parent: run.parent.runId.replace(/^run_/, "") })}` : ""}
        </Text>
        <RunScriptProgress theme={theme} run={run} />
      </View>
    </Pressable>
  );
  const actions = (
    <RunActions
      theme={theme}
      run={run}
      workspace={props.workspace}
      compact={compact}
      onOpenAgent={
        props.onOpenAgent && run.managerAgentId
          ? (agentId) => {
              opened();
              props.onOpenAgent!(agentId, hostOf(run));
            }
          : undefined
      }
      onOpenWorkspace={openWorkspace ? () => openWorkspace() : undefined}
    />
  );
  return (
    <Raised style={{ borderTopWidth: props.first ? 0 : 1, borderTopColor: theme.colors.border, paddingHorizontal: 12, paddingVertical: 10, gap: 8 }}>
      {compact ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
            {title}
            {actions}
          </View>
          {/* In rows: both stretch with `flex: 1`, which in this column would collapse their height. */}
          <View style={{ flexDirection: "row" }}>
            <StepLabels theme={theme} columns={columns} tints={tints} stepTints={stepTints} onPressLabel={(index) => shape.columns[index]?.block && props.onToggleBlock(shape.columns[index]!.block!.id)} />
          </View>
          <View style={{ flexDirection: "row" }}>
            <ProgressLine theme={theme} total={columns.length} position={position} marks={marks} color={color} moving={isMoving(state.tone)} />
          </View>
        </>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {title}
          <ProgressLine theme={theme} total={columns.length} position={position} marks={marks} color={color} moving={isMoving(state.tone)} />
          {actions}
        </View>
      )}
      {Object.entries(run.fanouts).map(([stepId, fanout]) => (
        <FanoutLanes key={stepId} theme={theme} run={run} stepId={stepId} fanout={fanout} compact={compact} runs={props.runs} onOpenWorkspace={props.onOpenWorkspace} />
      ))}
    </Raised>
  );
}

// ---------------------------------------------------------------- fan-out lanes

type FanoutChildInfo = RunSummary["fanouts"][string]["children"][number];

/** Lanes shown before "Show all": the ones that need a human come first, then running ones. */
const LANES_SHOWN = 6;

const LANE_RANK: Record<FanoutChildInfo["status"], number> = { running: 1, starting: 1, pending: 2, not_started: 3, failed: 3, canceled: 3, completed: 4 };

/** A pass's counts: started, running, done (completed), canceled, and failed (failed or never started). */
function fanoutCounts(children: FanoutChildInfo[]) {
  const count = (...statuses: FanoutChildInfo["status"][]) => children.filter((child) => statuses.includes(child.status)).length;
  return { started: children.filter((child) => child.runId !== null).length, running: count("starting", "running"), waiting: count("pending"), done: count("completed"), failed: count("failed", "not_started"), canceled: count("canceled") };
}

function countsText(t: T, children: FanoutChildInfo[], pool?: RunSummary["fanouts"][string]["pool"]): string {
  const counts = fanoutCounts(children);
  if (pool) {
    // A work pool grows: "started of total" would keep moving, so the counts are by state.
    return [t("cards.counts.running", { count: counts.running }), t("cards.counts.done", { count: counts.done }), counts.waiting ? t("cards.counts.queued", { count: counts.waiting }) : "", counts.failed ? t("cards.counts.failed", { count: counts.failed }) : "", counts.canceled ? t("cards.counts.canceled", { count: counts.canceled }) : "", t("cards.counts.refills", { count: pool.refills }), pool.status === "stopped" ? t("cards.counts.refillStopped") : ""].filter(Boolean).join(" · ");
  }
  return [t("cards.counts.started", { started: counts.started, total: children.length }), counts.running ? t("cards.counts.running", { count: counts.running }) : "", counts.waiting ? t("cards.counts.waiting", { count: counts.waiting }) : "", t("cards.counts.done", { count: counts.done }), counts.failed ? t("cards.counts.failed", { count: counts.failed }) : "", counts.canceled ? t("cards.counts.canceled", { count: counts.canceled }) : ""].filter(Boolean).join(" · ");
}

/** The refill passes of a work pool, oldest first and never removed: what each was given and which items it added. */
function RefillEntries(props: { theme: Theme; pool: NonNullable<RunSummary["fanouts"][string]["pool"]> }) {
  const { theme, pool } = props;
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  if (pool.passes.length === 0) return null;
  return (
    <View style={{ gap: 4 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={13} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("cards.refill.summary", { refills: pool.refills, count: pool.added })}</Text>
      </Pressable>
      {open
        ? pool.passes.map((pass) => (
            <Text key={pass.n} style={{ color: theme.colors.foregroundMuted, fontSize: 11, paddingLeft: 19 }}>
              {t("cards.refill.entry", { n: pass.n, detail: pass.status === "completed" ? (pass.added.length ? t("cards.refill.added", { items: `${pass.added.slice(0, 6).join(", ")}${pass.added.length > 6 ? ` +${pass.added.length - 6}` : ""}` }) : t("cards.refill.addedNothing")) : pass.status })}
              {pass.error ? ` · ${pass.error.slice(0, 120)}` : ""}
            </Text>
          ))
        : null}
    </View>
  );
}

/**
 * A fan-out step of a run, drawn inside the run's row as one compact lane per child run: its key, the child's own
 * progress line, its status, a "needs you" marker when the child has a gate open, and a press that opens the child's
 * workspace. Many children collapse to the first few (those needing a human first) with a scrolling "Show all";
 * earlier passes of the parent's loop stay viewable under "Earlier passes".
 */
function FanoutLanes(props: {
  theme: Theme;
  run: RunSummary;
  stepId: string;
  fanout: RunSummary["fanouts"][string];
  compact: boolean;
  runs: Map<string, RunSummary>;
  onOpenWorkspace?: ((workspaceId: string, host?: HostRef) => void) | undefined;
}) {
  const { theme, fanout } = props;
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(true);
  const [past, setPast] = useState(false);
  const title = stepTitleOf(props.run.playbook, props.stepId);
  return (
    <View style={{ gap: 6, paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: theme.colors.border }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={t("cards.fanout.passLabel", { title, n: fanout.loop + 1, counts: countsText(t, fanout.children, fanout.pool) })} onPress={() => setOpen(!open)} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={13} color={theme.colors.foregroundMuted} />
        <Text numberOfLines={2} style={{ flex: 1, color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {title} <Text style={{ color: theme.colors.foregroundMuted, fontWeight: "400" }}>{t("cards.fanout.passInline", { n: fanout.loop + 1, counts: countsText(t, fanout.children, fanout.pool) })}</Text>
        </Text>
      </Pressable>
      {open && fanout.pool ? <RefillEntries theme={theme} pool={fanout.pool} /> : null}
      {open ? <Lanes theme={theme} children={fanout.children} compact={props.compact} runs={props.runs} onOpenWorkspace={props.onOpenWorkspace} /> : null}
      {open && fanout.past.length > 0 ? (
        <View style={{ gap: 6 }}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: past }} onPress={() => setPast(!past)} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name={past ? "ChevronDown" : "ChevronRight"} size={13} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("cards.fanout.earlier", { count: fanout.past.length })}</Text>
          </Pressable>
          {past
            ? [...fanout.past].reverse().map((pass, index) => <PastPass key={`${pass.loop}-${index}`} theme={theme} pass={pass} compact={props.compact} runs={props.runs} onOpenWorkspace={props.onOpenWorkspace} />)
            : null}
        </View>
      ) : null}
    </View>
  );
}

function PastPass(props: { theme: Theme; pass: RunSummary["fanouts"][string]["past"][number]; compact: boolean; runs: Map<string, RunSummary>; onOpenWorkspace?: ((workspaceId: string, host?: HostRef) => void) | undefined }) {
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6, paddingLeft: 8 }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={12} color={props.theme.colors.foregroundMuted} />
        <Text style={{ flex: 1, color: props.theme.colors.foregroundMuted, fontSize: 11 }}>{t("cards.fanout.pass", { n: props.pass.loop + 1, counts: countsText(t, props.pass.children) })}</Text>
      </Pressable>
      {open ? <Lanes theme={props.theme} children={props.pass.children} compact={props.compact} runs={props.runs} onOpenWorkspace={props.onOpenWorkspace} /> : null}
    </View>
  );
}

function Lanes(props: { theme: Theme; children: FanoutChildInfo[]; compact: boolean; runs: Map<string, RunSummary>; onOpenWorkspace?: ((workspaceId: string, host?: HostRef) => void) | undefined }) {
  const { t } = useTranslation(messages);
  const [all, setAll] = useState(false);
  const needsYou = (child: FanoutChildInfo) => (child.runId ? (props.runs.get(child.runId)?.gates.filter(waitsForHuman).length ?? 0) > 0 : false);
  const ordered = useMemo(
    () => props.children.map((child, index) => ({ child, index })).sort((a, b) => Number(needsYou(b.child)) - Number(needsYou(a.child)) || LANE_RANK[a.child.status] - LANE_RANK[b.child.status] || a.index - b.index),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [props.children, props.runs],
  );
  const shown = all ? ordered : ordered.slice(0, LANES_SHOWN);
  const lanes = shown.map(({ child }) => <Lane key={child.key} theme={props.theme} child={child} compact={props.compact} run={child.runId ? props.runs.get(child.runId) : undefined} onOpenWorkspace={props.onOpenWorkspace} />);
  return (
    <View style={{ gap: 6 }}>
      {all && ordered.length > 12 ? <ScrollView style={{ maxHeight: 360 }} nestedScrollEnabled><View style={{ gap: 6 }}>{lanes}</View></ScrollView> : lanes}
      {ordered.length > LANES_SHOWN ? (
        <Pressable accessibilityRole="button" onPress={() => setAll(!all)}>
          <Text style={{ color: props.theme.colors.accent, fontSize: 11 }}>{all ? t("cards.lane.showFewer") : t("cards.lane.showAll", { count: ordered.length })}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** One child run: key, its own progress line, status, and a marker when a human is needed. */
function Lane(props: { theme: Theme; child: FanoutChildInfo; compact: boolean; run: RunSummary | undefined; onOpenWorkspace?: ((workspaceId: string, host?: HostRef) => void) | undefined }) {
  const { theme, child, run } = props;
  const { t, locale } = useTranslation(messages);
  const runState = run ? progress(t, locale, run) : null;
  const tone = laneTone(child.status, runState?.tone ?? null);
  const state = runState && tone ? { ...runState, tone } : null;
  const color = tone ? toneColor(theme, tone) : theme.colors.foregroundMuted;
  const gates = run?.gates.filter(waitsForHuman).length ?? 0;
  const recordFinal = child.status === "completed" || child.status === "failed" || child.status === "canceled" || child.status === "not_started";
  const status = runState && !recordFinal ? runState.status : child.error && child.status === "not_started" ? t("cards.lane.notStarted", { error: child.error }) : t(`cards.lane.status.${child.status}`);
  const open = run && props.onOpenWorkspace ? () => props.onOpenWorkspace!(run.workspaceId, hostOf(run)) : undefined;
  const columns = run ? mainSteps(run).length + 1 : 0;
  const line = state && run ? <ProgressLine theme={theme} total={columns} position={state.position} marks={state.marks} color={color} moving={isMoving(state.tone)} /> : null;
  const marker = gates > 0 ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      <Icon name="CircleDot" size={12} color={semanticColor(theme, "waiting")} />
      <Text style={{ color: semanticColor(theme, "waiting"), fontSize: 11, fontWeight: "600" }}>{t("cards.lane.needsYou")}</Text>
    </View>
  ) : null;
  const [history, setHistory] = useState(false);
  const refresh = useStoreRefresh();
  const restarts = child.previous.length;
  const priority = !isRemote(run) && run?.quotaPriority && isActive(run) ? <RunPriorityMenu theme={theme} runId={run.id} view={run.quotaPriority} onChanged={refresh} /> : !isRemote(run) && run?.quotaExempt && isActive(run) ? <RunExemptTag theme={theme} /> : null;
  return (
    <Raised style={{ gap: 2 }}>
    <Pressable
      accessibilityRole={open ? "button" : undefined}
      accessibilityLabel={`${child.key}: ${status}${restarts > 0 ? `, ${t("cards.lane.restarted", { count: restarts })}` : ""}${gates > 0 ? `, ${t("cards.lane.needsYouLabel")}` : ""}`}
      accessibilityHint={open ? t("cards.lane.opensWorkspace") : undefined}
      disabled={!open}
      onPress={open}
      style={{ flexDirection: props.compact ? "column" : "row", alignItems: props.compact ? "stretch" : "center", gap: props.compact ? 2 : 8 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, width: props.compact ? undefined : 150 }}>
        {state ? <ToneIcon tone={state.tone} color={color} size={11} /> : <Icon name="Circle" size={11} color={color} />}
        <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>{child.key}</Text>
        {props.compact ? marker : null}
        {props.compact ? priority : null}
      </View>
      {line ? <View style={{ flex: props.compact ? undefined : 1, minWidth: 80, flexDirection: "row" }}>{line}</View> : <View style={{ flex: props.compact ? undefined : 1 }} />}
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 11, width: props.compact ? undefined : 190 }}>{status}</Text>
      {props.compact ? null : marker}
      {props.compact ? null : priority}
    </Pressable>
    {restarts > 0 ? (
      <View style={{ gap: 2, paddingLeft: props.compact ? 0 : 156 }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: history }} accessibilityLabel={t("cards.lane.earlierRuns", { key: child.key, n: restarts })} onPress={() => setHistory(!history)}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("cards.lane.restartedBadge", { n: restarts })} {history ? "▾" : "▸"}</Text>
        </Pressable>
        {history
          ? child.previous.map((entry, index) => (
              <Text key={`${entry.runId}-${index}`} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {entry.runId} · {entry.status.replace("_", " ")}
                {entry.reason ? ` · ${entry.reason}` : ""}
              </Text>
            ))
          : null}
      </View>
    ) : null}
    </Raised>
  );
}

/** Room for the right-hand buttons of a row: priority, manager, workspace and archive. */
const ACTIONS_WIDTH = 130;

/** Open the run's Playbook Manager and its workspace, or archive a finished run: the right-hand buttons of a run or Needs you row. */
function RunActions(props: {
  theme: Theme;
  run: RunSummary;
  workspace: string;
  compact: boolean;
  onOpenAgent?: (agentId: string, host?: HostRef) => void;
  onOpenWorkspace?: (workspaceId: string, host?: HostRef) => void;
}) {
  const { theme, run } = props;
  const archive = useRpc(archiveRunRpc);
  const { t } = useTranslation(messages);
  const refresh = useStoreRefresh();
  const toast = useToast();
  // Only a finished run whose after-tasks are done can be archived.
  const archivable = isTerminal(run.status) && !isActive(run);
  return (
    <View style={{ width: props.compact ? undefined : ACTIONS_WIDTH, flexDirection: "row", justifyContent: "flex-end", alignItems: "center", gap: 10 }}>
      {!isRemote(run) && run.quotaPriority && isActive(run) ? <RunPriorityMenu theme={theme} runId={run.id} view={run.quotaPriority} onChanged={refresh} /> : !isRemote(run) && run.quotaExempt && isActive(run) ? <RunExemptTag theme={theme} /> : null}
      {props.onOpenAgent && run.managerAgentId ? (
        <IconButton theme={theme} icon="Bot" label={t("cards.actions.openManager", { id: shortId(run) })} onPress={() => props.onOpenAgent!(run.managerAgentId, hostOf(run))} />
      ) : null}
      {props.onOpenWorkspace ? (
        <IconButton theme={theme} icon="SquareArrowOutUpRight" label={t("cards.actions.openWorkspace", { name: props.workspace })} onPress={() => props.onOpenWorkspace!(run.workspaceId, hostOf(run))} />
      ) : null}
      {archivable && !isRemote(run) ? (
        <IconButton
          theme={theme}
          icon="Archive"
          label={t("cards.actions.archive", { id: shortId(run) })}
          hint={t("cards.actions.archiveHint")}
          onPress={() =>
            void archive({ runId: run.id })
              .then(refresh)
              .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)))
          }
        />
      ) : null}
    </View>
  );
}

function IconButton(props: { theme: Theme; icon: string; label: string; hint?: string; onPress(): void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={props.label} accessibilityHint={props.hint} hitSlop={6} onPress={props.onPress}>
      <Icon name={props.icon} size={15} color={props.theme.colors.foregroundMuted} />
    </Pressable>
  );
}

const RING = 12;
const TICK = 5;

/**
 * A track with a tick per column, filled in the run's colour up to its position, and a ring on
 * each live step (several when parallel steps run at once) that pulses while the run moves.
 */
function ProgressLine(props: { theme: Theme; total: number; position: number; marks: number[]; color: string; moving: boolean }) {
  const { theme, total, position, marks, color } = props;
  const filled = withAlpha(color, 0.75) ?? color;
  const pulse = usePulse(props.moving);
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityValue={{ min: 0, max: total - 1, now: position }}
      style={{ flex: 1, height: RING + 8, marginHorizontal: LABEL_WIDTH / 2, justifyContent: "center" }}
    >
      <View style={{ position: "absolute", left: 0, right: 0, height: 1, backgroundColor: theme.colors.border }} />
      <View style={{ position: "absolute", left: 0, width: at(position, total), height: 1.5, backgroundColor: filled }} />
      {Array.from({ length: total }, (_, index) =>
        marks.includes(index) ? null : (
          <View
            key={index}
            style={{
              position: "absolute",
              left: at(index, total),
              marginLeft: -TICK / 2,
              width: TICK,
              height: TICK,
              borderRadius: TICK / 2,
              backgroundColor: index <= position ? filled : theme.colors.surface1,
              borderWidth: 1,
              borderColor: index <= position ? filled : theme.colors.border,
            }}
          />
        ),
      )}
      {marks.map((index) => (
        <View key={`mark-${index}`} style={{ position: "absolute", left: at(index, total), marginLeft: -RING / 2, width: RING, height: RING }}>
          {props.moving ? (
            <Animated.View
              style={{
                position: "absolute",
                width: RING,
                height: RING,
                borderRadius: RING / 2,
                backgroundColor: color,
                opacity: pulse.interpolate({ inputRange: [0.3, 1], outputRange: [0.35, 0] }),
                transform: [{ scale: pulse.interpolate({ inputRange: [0.3, 1], outputRange: [1.9, 1] }) }],
              }}
            />
          ) : null}
          <View
            style={{
              width: RING,
              height: RING,
              borderRadius: RING / 2,
              borderWidth: 1.5,
              borderColor: color,
              backgroundColor: withAlpha(color, 0.18) ?? theme.colors.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: color }} />
          </View>
        </View>
      ))}
    </View>
  );
}
