import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  AgentWorkflowRunner,
  FileMemoryStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEventHandler,
  type JsonObject,
  type MemoryStore,
  type ModelProvider,
  type ToolDefinition
} from "@future-agi/omega-core";
import { perfPlannerSpec, repoScoutSpec } from "./agents.ts";
import type { NightopsConfig } from "./config.ts";
import { createModel } from "./model.ts";
import {
  createRunDir,
  createRunRecorder,
  findResumableRun,
  logNote,
  readSavedCheckpoint,
  slugify,
  updateManifest,
  type RunManifest,
  type RunStatus
} from "./persistence.ts";
import { createTools } from "./tools/index.ts";
import { resolveRepoRoot } from "./tools/fs-walk.ts";
import { teamWorkflow } from "./workflow.ts";

export interface TeamOverrides {
  readonly model?: ModelProvider;
  readonly tools?: readonly ToolDefinition[];
  /** Defaults to an encrypted FileMemoryStore at config.memoryFile; `false` runs without memory. */
  readonly memory?: MemoryStore | false;
  /** Observes every workflow event after it has been recorded to disk. */
  readonly onEvent?: AgentWorkflowStreamEventHandler;
}

export interface Team {
  readonly workflow: AgentWorkflow;
  runner(runDir: string): AgentWorkflowRunner;
}

/** Builds the runtime both agents share. A resume must use the same tools and model id as the run it continues. */
export function createTeam(config: NightopsConfig, overrides: TeamOverrides = {}): Team {
  const model = overrides.model ?? createModel(config.model);
  const tools = new ToolRegistry();
  for (const definition of overrides.tools ?? createTools(config.runsDir)) tools.register(definition);
  const memory = overrides.memory === undefined ? createMemory(config.memoryFile) : overrides.memory;
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools, ...(memory === false ? {} : { memory }) });
  const scout = repoScoutSpec();
  const planner = perfPlannerSpec();
  const workflow = teamWorkflow(scout, planner);
  return {
    workflow,
    runner(runDir) {
      const record = createRunRecorder(runDir);
      const observe = overrides.onEvent;
      const onEvent: AgentWorkflowStreamEventHandler = observe
        ? async (event) => {
            record(event);
            await observe(event);
          }
        : record;
      // No durable tool journal: every tool is read-only or idempotent (write_artifacts overwrites its own
      // files), and finished steps come back from the checkpoint, so only the step in flight re-runs on resume.
      return new AgentWorkflowRunner({ runtime, agents: [scout, planner], onEvent, journal: false });
    }
  };
}

export function createMemory(file: string): MemoryStore {
  mkdirSync(dirname(file), { recursive: true });
  // Encrypted at rest by default; the key file is created beside the store (mode 0600).
  return new FileMemoryStore(file);
}

export interface PlanningRequest {
  readonly repoPath: string;
  /** Start a new run even when an unfinished one exists for this repository. */
  readonly fresh?: boolean;
  /** Scheduled runs: only resume a run of the same night. */
  readonly epochId?: string;
  readonly now?: Date;
}

export interface PlanningResult {
  readonly runDir: string;
  readonly manifest: RunManifest;
  readonly resumed: boolean;
  readonly output?: AgentWorkflowRunOutput;
}

/** Starts a planning run, or resumes the newest unfinished run for the same repository from its last checkpoint. */
export async function runPlanning(config: NightopsConfig, team: Team, request: PlanningRequest): Promise<PlanningResult> {
  const repoPath = resolveRepoRoot(request.repoPath);
  const existing = request.fresh ? undefined : findResumableRun(config.runsDir, repoPath, request.epochId);
  if (existing !== undefined) {
    const saved = readSavedCheckpoint(existing.runDir);
    if (saved !== undefined && saved.checkpoint.phase === "finished") {
      // The process died after the last checkpoint but before the manifest was updated.
      logNote(existing.runDir, "found a finished checkpoint; marking the run succeeded without re-running");
      return { runDir: existing.runDir, manifest: updateManifest(existing.runDir, { status: "succeeded" }), resumed: true };
    }
    if (saved !== undefined) {
      const { checkpoint } = saved;
      logNote(existing.runDir, `resuming from ${checkpoint.phase} checkpoint at superstep ${checkpoint.superstep}; completed [${checkpoint.completedNodeIds.join(",")}], next [${checkpoint.nextNodeIds.join(",")}]`);
      const input = (checkpoint.state as { input: JsonObject }).input;
      const output = await team.runner(existing.runDir).resume(team.workflow, runInput(existing.manifest, input), { checkpoint });
      return { runDir: existing.runDir, manifest: finish(existing.runDir, existing.manifest, output), resumed: true, output };
    }
  }
  const { runDir, manifest } = createRunDir(config.runsDir, repoPath, request.now ?? new Date(), request.epochId);
  const epoch = request.epochId === undefined ? "" : ` (epoch ${request.epochId})`;
  logNote(runDir, `starting run for ${repoPath}${epoch}`);
  const input: JsonObject = { repoPath, runDir, targets: { ...config.targets } };
  const output = await team.runner(runDir).run(team.workflow, runInput(manifest, input));
  return { runDir, manifest: finish(runDir, manifest, output), resumed: false, output };
}

function runInput(manifest: RunManifest, input: JsonObject): { input: JsonObject; sessionId: string; workspaceId: string; userId: string } {
  return { input, sessionId: manifest.runId, workspaceId: `repo-${slugify(manifest.repoName)}`, userId: "nightops" };
}

function finish(runDir: string, manifest: RunManifest, output: AgentWorkflowRunOutput): RunManifest {
  let status: RunStatus = "failed";
  if (output.status === "succeeded") status = "succeeded";
  else if (output.status === "waiting") status = "waiting";
  const failedStep = output.steps.find((step) => step.status === "failed");
  const lastError = status === "failed" ? describeFailure(output, failedStep?.nodeId) : undefined;
  const reason = lastError === undefined ? "" : ": " + lastError;
  logNote(runDir, `workflow run ${output.id} ended ${output.status}${reason}`);
  return updateManifest(runDir, {
    status,
    attempts: manifest.attempts + 1,
    workflowRunIds: [...manifest.workflowRunIds, output.id],
    ...(lastError === undefined ? {} : { lastError })
  });
}

function describeFailure(output: AgentWorkflowRunOutput, nodeId: string | undefined): string {
  const result = output.output;
  const error = result !== null && typeof result === "object" && !Array.isArray(result) ? result.error : undefined;
  const detail = typeof error === "string" ? error : output.statusReason;
  return `${nodeId ?? "workflow"}: ${detail ?? output.status}`;
}
