import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { listRuns, readSavedCheckpoint } from "../src/persistence.ts";
import { createTeam, runPlanning } from "../src/team.ts";
import { EXPRESS_FIXTURE, countingTools, readCounts, tempDir, testConfig } from "./helpers/harness.ts";

const CHILD = fileURLToPath(new URL("./helpers/crash-child.ts", import.meta.url));

/** Runs the child until `hangAt` has started (per its steps.log), then kills it with SIGKILL. */
async function crashAt(dir: string, hangAt: string): Promise<{ signal: NodeJS.Signals | null }> {
  const child = spawn(process.execPath, [CHILD, dir, EXPRESS_FIXTURE, hangAt], { stdio: "ignore" });
  const exited = new Promise<{ signal: NodeJS.Signals | null }>((resolveExit) => child.once("exit", (_code, signal) => resolveExit({ signal })));
  const runsDir = join(dir, "runs");
  const started = Date.now();
  const reached = (): boolean => {
    if (!existsSync(runsDir)) return false;
    return readdirSync(runsDir).some((name) => {
      const log = join(runsDir, name, "steps.log");
      return existsSync(log) && readFileSync(log, "utf8").includes(`step.started              node=${hangAt}`);
    });
  };
  while (!reached()) {
    if (child.exitCode !== null) throw new Error("child exited before reaching the hanging step");
    if (Date.now() - started > 30_000) throw new Error("child never reached the hanging step");
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  child.kill("SIGKILL");
  return exited;
}

test("a run killed mid-step resumes from its last checkpoint and does not repeat finished steps", async () => {
  const dir = tempDir("crash");
  const crash = await crashAt(dir, "draft_test_plan");
  assert.equal(crash.signal, "SIGKILL");

  const config = testConfig(dir);
  const [run] = listRuns(config.runsDir);
  assert.ok(run, "the killed run left a run folder");
  assert.equal(run.manifest.status, "running");
  const saved = readSavedCheckpoint(run.runDir);
  assert.ok(saved);
  assert.equal(saved.checkpoint.phase, "after_superstep");
  assert.deepEqual(saved.checkpoint.nextNodeIds, ["draft_test_plan"]);
  assert.deepEqual(saved.checkpoint.completedNodeIds, ["input", "scan_repository", "map_endpoints", "analyze_dependencies", "detect_concerns", "repo_scout"]);
  assert.equal(existsSync(join(run.runDir, "checkpoint.json.tmp")), false, "no torn checkpoint write");

  // A new process (here: this one) restarts and picks the run up.
  const counter = join(dir, "calls.log");
  const team = createTeam(config, { memory: false, tools: countingTools(config.runsDir, counter) });
  const result = await runPlanning(config, team, { repoPath: EXPRESS_FIXTURE });

  assert.equal(result.resumed, true);
  assert.equal(result.runDir, run.runDir, "the same run folder is continued");
  assert.equal(result.manifest.status, "succeeded");
  assert.equal(result.manifest.attempts, 1);
  assert.deepEqual(readCounts(counter), {
    scan_repository: 1,
    map_endpoints: 1,
    analyze_dependencies: 1,
    detect_concerns: 1,
    draft_test_plan: 2, // in flight at the kill, so it runs again
    write_artifacts: 1
  });
  const resumedSteps = result.output?.steps.filter((step) => step.superstep > saved.checkpoint.superstep).map((step) => step.nodeId);
  assert.deepEqual(resumedSteps, ["draft_test_plan", "perf_planner", "write_artifacts", "final"]);
  assert.ok(existsSync(join(run.runDir, "test-plan.md")));

  const log = readFileSync(join(run.runDir, "steps.log"), "utf8");
  assert.match(log, /note\s+resuming from after_superstep checkpoint at superstep 5; .*next \[draft_test_plan\]/);
  assert.match(log, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z step\.finished\s+node=write_artifacts/m);
  assert.doesNotMatch(log, /model\.stream/);
});

test("a failed run resumes by re-running only the failed step", async () => {
  const dir = tempDir("failed");
  const config = testConfig(dir);
  const counter = join(dir, "calls.log");
  const failing = createTeam(config, { memory: false, tools: countingTools(config.runsDir, counter, { failAt: "detect_concerns" }) });
  const failed = await runPlanning(config, failing, { repoPath: EXPRESS_FIXTURE });
  assert.equal(failed.manifest.status, "failed");
  assert.match(failed.manifest.lastError ?? "", /detect_concerns/);
  assert.equal(readSavedCheckpoint(failed.runDir)?.checkpoint.phase, "failed");

  const fixed = createTeam(config, { memory: false, tools: countingTools(config.runsDir, counter) });
  const resumed = await runPlanning(config, fixed, { repoPath: EXPRESS_FIXTURE });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.manifest.status, "succeeded");
  assert.equal(resumed.manifest.attempts, 2);
  assert.equal(readCounts(counter).scan_repository, 1);
  assert.equal(readCounts(counter).detect_concerns, 2);
});

test("--new starts a fresh run even when an unfinished one exists", async () => {
  const dir = tempDir("fresh");
  const config = testConfig(dir);
  const counter = join(dir, "calls.log");
  const failing = createTeam(config, { memory: false, tools: countingTools(config.runsDir, counter, { failAt: "scan_repository" }) });
  await runPlanning(config, failing, { repoPath: EXPRESS_FIXTURE, now: new Date("2026-12-01T00:00:00Z") });
  const team = createTeam(config, { memory: false });
  const fresh = await runPlanning(config, team, { repoPath: EXPRESS_FIXTURE, fresh: true, now: new Date("2026-12-01T00:01:00Z") });
  assert.equal(fresh.resumed, false);
  assert.equal(fresh.manifest.status, "succeeded");
  assert.equal(listRuns(config.runsDir).length, 2);
});

test("a run whose finished checkpoint was saved but whose manifest was not is closed without re-running", async () => {
  const dir = tempDir("finished");
  const config = testConfig(dir);
  const team = createTeam(config, { memory: false });
  const first = await runPlanning(config, team, { repoPath: EXPRESS_FIXTURE });
  // Simulate a kill between the finished checkpoint and the manifest update.
  const { writeJsonAtomic } = await import("../src/persistence.ts");
  writeJsonAtomic(join(first.runDir, "run.json"), { ...first.manifest, status: "running" });
  const again = await runPlanning(config, team, { repoPath: EXPRESS_FIXTURE });
  assert.equal(again.resumed, true);
  assert.equal(again.output, undefined);
  assert.equal(again.manifest.status, "succeeded");
});

test("a recorder that cannot write fails the run instead of continuing unsaved", async () => {
  const dir = tempDir("diskfull");
  const config = testConfig(dir);
  const counter = join(dir, "calls.log");
  const team = createTeam(config, {
    memory: false,
    tools: countingTools(config.runsDir, counter),
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed" && event.checkpoint?.superstep === 1) throw new Error("ENOSPC: no space left on device");
    }
  });
  const result = await runPlanning(config, team, { repoPath: EXPRESS_FIXTURE });
  assert.equal(result.manifest.status, "failed");
  assert.match(result.manifest.lastError ?? "", /ENOSPC/);
  assert.equal(readCounts(counter).map_endpoints, undefined, "nothing after the unsaved checkpoint ran");
});
