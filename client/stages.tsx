import { useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { admissionStatusRpc } from "../shared/contracts";
import { isTerminal, type RunSummary, type Stage } from "../shared/types";
import { ADMISSION_POLL_MS, admissionLine, failureHeading, heldView } from "./admission";
import { messages } from "./i18n";
import { lastLines } from "./script-output";
import { englishTr, type Tr } from "./tr";
import type { Theme } from "./theme";
import { runTone } from "./run-tabs";
import { semanticColor } from "./semantic-colors";
import { useHostedRpc } from "./host-bridge";
import { viaOfRun, type HostRef } from "./peer-snapshot";

/** What the stages need of a run: a summary or a whole run. */
export type StageRun = Pick<RunSummary, "id" | "workspaceId" | "createdAt" | "status" | "batch" | "jobs" | "playbook" | "gates" | "after" | "pausedAt" | "rateHold"> & { hostInfo?: HostRef };

/** The batches of a pipeline, newest first. */
export function batchesOf(pipeline: StageRun, runs: readonly StageRun[]): StageRun[] {
  return runs.filter((run) => run.batch?.pipelineId === pipeline.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** A batch's name, from its stage: "Dev batch". */
export function batchName(run: StageRun, t: Tr = englishTr): string {
  const title = run.playbook.title;
  const cut = title.lastIndexOf(" · ");
  return t("graph.stages.batchName", { stage: cut === -1 ? (run.batch?.stage ?? title) : title.slice(cut + 3) });
}

/** "1 job", "3 jobs". */
function jobsLabel(count: number, t: Tr): string {
  return t("graph.stages.jobs", { count });
}

/** Jobs not ended yet, on a pipeline: "1 job", "3 jobs". */
export function openJobsLabel(pipeline: StageRun, t: Tr = englishTr): string {
  return jobsLabel(pipeline.jobs.filter((job) => job.status === "open").length, t);
}

/** A stage's admission check (`queue.admit`): running or waiting for the next one, with an alert when the last check failed. */
function AdmissionInfo(props: { theme: Theme; pipeline: StageRun; stage: Stage; waiting: number }) {
  const { theme, pipeline, stage } = props;
  const { t } = useTranslation(messages);
  const fetchStatus = useHostedRpc(admissionStatusRpc);
  const query = useQuery({
    queryKey: ["playbooks", "admission", pipeline.hostInfo?.serverId ?? "local", pipeline.id],
    queryFn: () => fetchStatus({ runId: pipeline.id }, viaOfRun(pipeline)),
    refetchInterval: props.waiting > 0 ? ADMISSION_POLL_MS : false,
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (props.waiting === 0) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [props.waiting]);
  const status = query.data?.stages[stage.id];
  const line = admissionLine(status, props.waiting, now, t);
  return (
    <View accessibilityLabel={t("graph.stages.admission", { title: stage.title, text: line.text })} style={{ gap: 2 }}>
      <Text style={{ color: line.kind === "failed" ? semanticColor(theme, "failed") : theme.colors.foregroundMuted, fontSize: 11 }}>{line.text}</Text>
      {line.error && status ? (
        <View accessibilityRole="alert" style={{ gap: 2, borderRadius: 6, borderWidth: 1, borderColor: semanticColor(theme, "failed"), padding: 6 }}>
          <Text style={{ color: semanticColor(theme, "failed"), fontSize: 11, fontWeight: "600" }}>{failureHeading(status, line.error, t)}</Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>{line.error.message}</Text>
          {line.error.tail ? (
            <Text numberOfLines={6} style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontFamily: "monospace" }}>
              {lastLines(line.error.tail, 6)}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** A waiting job: its label, and when a stage's admission holds it, a "Held" badge with the reason, since when and the last check. */
function WaitingJob(props: { theme: Theme; job: StageRun["jobs"][number]; stage: string; asked: boolean; now: number }) {
  const { theme, job } = props;
  const { t } = useTranslation(messages);
  const entry = job.waiting.find((place) => place.stage === props.stage)!;
  const held = heldView(entry, props.now, t);
  return (
    <View accessibilityLabel={held ? t("graph.admission.heldLabel", { job: job.label, badge: held.badge.toLowerCase(), reason: held.reason }) : job.label} style={{ gap: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, color: semanticColor(theme, "waiting"), fontSize: 12 }}>
          {job.label}
        </Text>
        {held ? (
          <Text style={{ color: semanticColor(theme, "waiting"), fontSize: 10, fontWeight: "600", borderRadius: 4, borderWidth: 1, borderColor: semanticColor(theme, "waiting"), paddingHorizontal: 4 }}>{held.badge}</Text>
        ) : null}
        {job.requeued && job.requeued.stage === props.stage ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "600", borderRadius: 4, borderWidth: 1, borderColor: theme.colors.foregroundMuted, paddingHorizontal: 4 }}>{t("graph.stages.requeued")}</Text>
        ) : null}
        {job.reopens.length > 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10, fontWeight: "600", borderRadius: 4, borderWidth: 1, borderColor: theme.colors.foregroundMuted, paddingHorizontal: 4 }}>{job.reopens.length > 1 ? t("graph.stages.requeuedByHandTimes", { times: job.reopens.length }) : t("graph.stages.requeuedByHand")}</Text>
        ) : null}
        {props.asked ? <Text style={{ color: semanticColor(theme, "waiting"), fontSize: 10, fontWeight: "600" }}>{t("graph.stages.needsYou")}</Text> : null}
      </View>
      {job.requeued && job.requeued.stage === props.stage ? (
        <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: 11 }}>
          {t("graph.stages.reasonLine", { outcome: job.requeued.outcome, reason: job.requeued.reason })}
          {job.requeued.blocker ? ` · ${t("graph.stages.blocker", { blocker: job.requeued.blocker })}` : ""}
        </Text>
      ) : null}
      {held ? (
        <>
          <Text numberOfLines={3} style={{ color: theme.colors.foreground, fontSize: 11 }}>
            {held.reason}
          </Text>
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 10 }}>
            {held.detail}
          </Text>
        </>
      ) : null}
    </View>
  );
}

/**
 * A singleton pipeline's stages, in `needs` order: each one's waiting list (the jobs waiting
 * there, oldest first) and its current batch.
 */
export function Stages(props: { theme: Theme; pipeline: StageRun; runs: readonly StageRun[]; onOpenBatch?: (run: StageRun) => void }) {
  const { theme, pipeline } = props;
  const { t } = useTranslation(messages);
  const stages = pipeline.playbook.singleton?.stages ?? [];
  const batches = batchesOf(pipeline, props.runs);
  const [now, setNow] = useState(() => Date.now());
  const anyHeld = pipeline.jobs.some((job) => job.waiting.some((place) => place.held));
  useEffect(() => {
    if (!anyHeld) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [anyHeld]);
  return (
    // The stages share the row's width, with an arrow between each one and the next.
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {stages.map((stage, index) => {
        const waiting = pipeline.jobs
          .filter((job) => job.status === "open" && job.waiting.some((place) => place.stage === stage.id))
          .sort((a, b) => a.waiting.find((place) => place.stage === stage.id)!.since.localeCompare(b.waiting.find((place) => place.stage === stage.id)!.since));
        const batch = batches.find((candidate) => candidate.batch!.stage === stage.id && !isTerminal(candidate.status));
        const last = batches.find((candidate) => candidate.batch!.stage === stage.id && isTerminal(candidate.status));
        // Detached jobs this stage's last batch settled with an outcome (ejected...) that nobody started a follow-up for.
        const handOff = last && pipeline.playbook.outcomes.length > 0 ? pipeline.jobs.filter((job) => job.detached && job.status === "settled" && job.outcome !== null && job.outcome !== pipeline.playbook.outcomes[0] && (job.followUpPending ?? job.followUps.length === 0) && last.jobs.some((copy) => copy.id === job.id)) : [];
        // A paused or on-hold batch is violet, a running one blue.
        const batchTone = batch && runTone(batch, false) === "paused" ? "paused" : "running";
        const inBatch = batch ? batch.jobs.filter((job) => job.status === "open").length : 0;
        const onHold = batch !== undefined && batch.rateHold && batch.pausedAt === null;
        return (
          <Fragment key={stage.id}>
            {index > 0 ? (
              <Text accessibilityElementsHidden importantForAccessibility="no" style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
                →
              </Text>
            ) : null}
            <View
              accessibilityLabel={t("graph.stages.stageLabel", {
                title: stage.title,
                jobs: jobsLabel(waiting.length, t),
                batch: batch ? t(batchTone === "paused" ? (onHold ? "graph.stages.batchOnHold" : "graph.stages.batchPaused") : "graph.stages.batchRunning", { id: batch.id, jobs: jobsLabel(inBatch, t) }) : t("graph.stages.noBatch"),
              })}
              style={{ flexGrow: 1, flexBasis: 0, minWidth: 200, alignSelf: "stretch", borderRadius: 10, borderWidth: 1, borderColor: batch ? semanticColor(theme, batchTone) : theme.colors.border, backgroundColor: theme.colors.surface1, padding: 10, gap: 6 }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {stage.title}
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "400" }}> · {stage.mode}</Text>
              </Text>
              <View style={{ gap: 2 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("graph.stages.waitingList")}</Text>
                {waiting.length === 0 ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("graph.stages.empty")}</Text>
                ) : (
                  waiting.map((job) => <WaitingJob key={job.id} theme={theme} job={job} stage={stage.id} asked={pipeline.gates.some((gate) => gate.kind === "admission" && gate.jobId === job.id && gate.status === "pending")} now={now} />)
                )}
                {stage.admit ? <AdmissionInfo theme={theme} pipeline={pipeline} stage={stage} waiting={waiting.filter((job) => !job.waiting.find((place) => place.stage === stage.id)!.forced).length} /> : null}
              </View>
              <View style={{ gap: 2 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{t("graph.stages.batch")}</Text>
                {batch ? (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("graph.stages.openBatch", { id: batch.id })} disabled={!props.onOpenBatch} onPress={() => props.onOpenBatch?.(batch)}>
                    <Text numberOfLines={2} style={{ color: semanticColor(theme, batchTone), fontSize: 12 }}>
                      {t("graph.stages.batchLine", { id: batch.id.replace(/^run_/, ""), jobs: jobsLabel(inBatch, t), state: batch.status === "waiting_gate" ? t("graph.stages.waitingHuman") : batchTone === "paused" ? t(onHold ? "graph.stages.onHold" : "graph.stages.paused") : t("graph.stages.running") })}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {last ? t("graph.stages.noneRunning", { id: last.id.replace(/^run_/, ""), status: t(`graph.status.${last.status}`) }) : t("graph.stages.noneYet")}
                  </Text>
                )}
                {handOff.length > 0 ? (
                  <Text accessibilityLabel={t("graph.stages.handOffLabel", { jobs: jobsLabel(handOff.length, t) })} style={{ color: semanticColor(theme, "waiting"), fontSize: 11 }}>
                    {t("graph.stages.handOff", { jobs: jobsLabel(handOff.length, t), outcomes: [...new Set(handOff.map((job) => job.outcome))].join(t("graph.sep")) })}
                  </Text>
                ) : null}
              </View>
            </View>
          </Fragment>
        );
      })}
    </View>
  );
}
