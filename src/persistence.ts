import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent } from "@future-agi/omega-core";

export type RunStatus = "running" | "succeeded" | "failed" | "waiting";

export interface RunManifest {
  readonly runId: string;
  readonly repoPath: string;
  readonly repoName: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: RunStatus;
  readonly attempts: number;
  readonly workflowRunIds: readonly string[];
  /** Set for scheduled runs: the night this run belongs to (see schedule.ts). */
  readonly epochId?: string;
  readonly lastError?: string;
}

export interface SavedCheckpoint {
  readonly workflowRunId: string;
  readonly checkpoint: AgentWorkflowCheckpoint;
}

const MANIFEST = "run.json";
const CHECKPOINT = "checkpoint.json";

/** Write-then-rename, so a process killed mid-write leaves the previous file whole. */
export function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

export function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** Resolves `candidate` and refuses any path outside `runsRoot`, so tools cannot write elsewhere. */
export function assertInsideRunsRoot(runsRoot: string, candidate: string): string {
  const root = resolve(runsRoot);
  const full = resolve(candidate);
  const rel = relative(root, full);
  if (rel === "" || rel.startsWith("..") || rel.includes(`..${sep}`) || resolve(root, rel) !== full) {
    throw new Error(`Refusing to write outside ${root}: ${candidate}`);
  }
  return full;
}

export function slugify(value: string): string {
  const slug = value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join("-");
  return slug.slice(0, 40) || "repo";
}

/** `2026-12-17T07:30:00.123Z` → `20261217T073000Z`, safe in folder names and sortable. */
export function compactTimestamp(date: Date): string {
  return date.toISOString().replaceAll(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export function createRunDir(runsRoot: string, repoPath: string, now: Date, epochId?: string): { runDir: string; manifest: RunManifest } {
  const repoName = basename(resolve(repoPath));
  const runId = `${compactTimestamp(now)}_${slugify(repoName)}`;
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const at = now.toISOString();
  const manifest: RunManifest = {
    runId,
    repoPath: resolve(repoPath),
    repoName,
    createdAt: at,
    updatedAt: at,
    status: "running",
    attempts: 0,
    workflowRunIds: [],
    ...(epochId === undefined ? {} : { epochId })
  };
  writeJsonAtomic(join(runDir, MANIFEST), manifest);
  return { runDir, manifest };
}

export function readManifest(runDir: string): RunManifest {
  return readJson<RunManifest>(join(runDir, MANIFEST));
}

export function updateManifest(runDir: string, patch: Partial<RunManifest>): RunManifest {
  const next = { ...readManifest(runDir), ...patch, updatedAt: new Date().toISOString() };
  writeJsonAtomic(join(runDir, MANIFEST), next);
  return next;
}

export function readSavedCheckpoint(runDir: string): SavedCheckpoint | undefined {
  const file = join(runDir, CHECKPOINT);
  return existsSync(file) ? readJson<SavedCheckpoint>(file) : undefined;
}

export function listRuns(runsRoot: string): Array<{ runDir: string; manifest: RunManifest }> {
  if (!existsSync(runsRoot)) return [];
  return readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(runsRoot, entry.name, MANIFEST)))
    .map((entry) => ({ runDir: join(runsRoot, entry.name), manifest: readManifest(join(runsRoot, entry.name)) }))
    .sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt));
}

/** The newest unfinished run for this repository (and epoch, when given) that has a checkpoint to resume from. */
export function findResumableRun(runsRoot: string, repoPath: string, epochId?: string): { runDir: string; manifest: RunManifest } | undefined {
  const target = resolve(repoPath);
  return listRuns(runsRoot)
    .filter(({ runDir, manifest }) => {
      if (manifest.repoPath !== target || manifest.status === "succeeded") return false;
      if (epochId !== undefined && manifest.epochId !== epochId) return false;
      return existsSync(join(runDir, CHECKPOINT));
    })
    .at(-1);
}

/**
 * The run's event handler. The workflow runner awaits it, so every line and checkpoint is on disk
 * before the next superstep starts (cookbook 39). A throw here fails the run instead of letting it
 * continue unsaved.
 */
export function createRunRecorder(runDir: string): (event: AgentWorkflowStreamEvent) => void {
  return (event) => {
    // Token-level model stream events would drown the step log; the step's started/finished lines cover the model call.
    if (event.kind === "workflow.model.stream") return;
    appendFileSync(join(runDir, "steps.log"), `${formatLogLine(event)}\n`);
    appendFileSync(join(runDir, "events.jsonl"), `${JSON.stringify(eventRecord(event))}\n`);
    if (event.kind === "workflow.checkpointed" && event.checkpoint !== undefined) {
      writeJsonAtomic(join(runDir, CHECKPOINT), { workflowRunId: event.workflowRunId, checkpoint: event.checkpoint } satisfies SavedCheckpoint);
      appendFileSync(
        join(runDir, "checkpoints.jsonl"),
        `${JSON.stringify({ at: event.timestamp, phase: event.checkpoint.phase, superstep: event.checkpoint.superstep, completed: event.checkpoint.completedNodeIds, next: event.checkpoint.nextNodeIds })}\n`
      );
    }
  };
}

/** Appends a line to steps.log for things that happen outside the workflow (start, resume, schedule decisions). */
export function logNote(runDir: string, message: string, at = new Date()): void {
  appendFileSync(join(runDir, "steps.log"), `${at.toISOString()} note                      ${message}\n`);
}

export function formatLogLine(event: AgentWorkflowStreamEvent): string {
  const parts = [event.timestamp, event.kind.replace("workflow.", "").padEnd(25)];
  if (event.kind === "workflow.started" || event.kind === "workflow.finished" || event.kind === "workflow.failed") parts.push(`run=${event.workflowRunId}`);
  if (event.nodeId !== undefined) parts.push(`node=${event.nodeId}`);
  if (event.superstep !== undefined) parts.push(`superstep=${event.superstep}`);
  if (event.attempt !== undefined && event.attempt > 1) parts.push(`attempt=${event.attempt}`);
  if (event.step?.status !== undefined) parts.push(`status=${event.step.status}`);
  if (event.checkpoint !== undefined) parts.push(`phase=${event.checkpoint.phase} next=[${event.checkpoint.nextNodeIds.join(",")}]`);
  if (event.error !== undefined) parts.push(`error=${JSON.stringify(event.error)}`);
  return parts.join(" ");
}

/** A compact, output-free record of an event: step outputs live in checkpoints, not in the log. */
function eventRecord(event: AgentWorkflowStreamEvent): Record<string, unknown> {
  return {
    at: event.timestamp,
    kind: event.kind,
    workflowRunId: event.workflowRunId,
    traceId: event.traceId,
    nodeId: event.nodeId,
    nodeKind: event.nodeKind,
    superstep: event.superstep,
    attempt: event.attempt,
    status: event.step?.status,
    phase: event.checkpoint?.phase,
    next: event.checkpoint?.nextNodeIds,
    error: event.error
  };
}
