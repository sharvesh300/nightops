import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";
import { acquireLock } from "../src/lock.ts";
import { assertInsideRunsRoot, compactTimestamp, findResumableRun, slugify, writeJsonAtomic } from "../src/persistence.ts";
import { EXPRESS_FIXTURE, tempDir } from "./helpers/harness.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function cli(dir: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    NIGHTOPS_RUNS_DIR: join(dir, "runs"),
    NIGHTOPS_SCHEDULE_FILE: join(dir, "nightops.schedule.json"),
    NIGHTOPS_MEMORY_FILE: join(dir, "memory.json")
  };
  const run = spawnSync(process.execPath, [CLI, ...args], { env, encoding: "utf8", timeout: 60_000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

test("npm start plans a repository and prints where the log and plan are", () => {
  const dir = tempDir("cli");
  const first = cli(dir, ["plan", "--repo", EXPRESS_FIXTURE]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^model: echo \(keyless\)$/m);
  assert.match(first.stdout, /^started run \d{8}T\d{6}Z_express-api: succeeded \(attempt 1\)$/m);
  assert.match(first.stdout, /plan: .*test-plan\.md$/m);
  assert.doesNotMatch(first.stderr, /TOOL_JOURNAL_ABSENT/);
  const status = cli(dir, ["status"]);
  assert.match(status.stdout, /_express-api {2}succeeded attempts=1$/m);
});

test("cli: help, empty status, schedule init and a not-due tick", () => {
  const dir = tempDir("cli-schedule");
  assert.match(cli(dir, ["--help"]).stdout, /^Usage:/m);
  assert.match(cli(dir, ["status"]).stdout, /no runs yet/);
  const init = cli(dir, ["schedule-init", "--repo", EXPRESS_FIXTURE, "--now", "2026-12-13T15:00:00Z", "--hour", "3"]);
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /lastRunAt 2026-12-13T03:00:00\.000Z/);
  const tick = cli(dir, ["tick", "--now", "2026-12-13T16:00:00Z"]);
  assert.equal(tick.status, 0, tick.stderr);
  assert.match(tick.stdout, /^not due; next run at 2026-12-14T03:00:00\.000Z$/m);
  const ran = cli(dir, ["tick", "--now", "2026-12-14T03:00:05Z"]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /^epoch nightly-20261214T030000Z; lastRunAt 2026-12-14T03:00:00\.000Z$/m);
});

test("cli: usage errors exit non-zero with a message", () => {
  const dir = tempDir("cli-errors");
  assert.match(cli(dir, ["plan"]).stderr, /No repository/);
  assert.match(cli(dir, ["schedule-init"]).stderr, /needs --repo/);
  assert.match(cli(dir, ["tick"]).stderr, /No schedule/);
  assert.match(cli(dir, ["tick", "--now", "nope"]).stderr, /is not a date|No schedule/);
  assert.equal(cli(dir, ["bogus"]).status, 64);
  assert.match(cli(dir, ["plan", "--repo", join(dir, "missing")]).stderr, /not a directory/);
});

test("config reads targets from the environment and rejects bad numbers", () => {
  const config = readConfig({ NIGHTOPS_TARGET_VUS: "120", NIGHTOPS_ERROR_RATE: "0.005", NIGHTOPS_REPO_PATH: "../api", OMEGA_MODEL: "m", OMEGA_MODEL_API_KEY: "k" }, "/srv/nightops");
  assert.equal(config.targets.targetVus, 120);
  assert.equal(config.targets.errorRate, 0.005);
  assert.equal(config.repoPath, "/srv/api");
  assert.equal(config.runsDir, "/srv/nightops/runs");
  assert.equal(config.model.apiKey, "k");
  assert.throws(() => readConfig({ NIGHTOPS_TARGET_VUS: "-1" }), /positive number/);
  assert.throws(() => readConfig({ NIGHTOPS_ERROR_RATE: "5" }), /fraction/);
});

test("the lock blocks a second live process and takes over a dead one's", () => {
  const dir = tempDir("lock");
  const file = join(dir, "runs", ".lock");
  const release = acquireLock(file);
  writeFileSync(file, String(process.ppid));
  assert.throws(() => acquireLock(file), /Another Nightops process/);
  writeFileSync(file, "999999999");
  const again = acquireLock(file);
  assert.equal(readFileSync(file, "utf8"), String(process.pid));
  again();
  release();
});

test("persistence helpers: path guard, slugs, timestamps, resumable lookup", () => {
  const dir = tempDir("persist");
  const runs = join(dir, "runs");
  assert.equal(assertInsideRunsRoot(runs, join(runs, "a")), join(runs, "a"));
  assert.throws(() => assertInsideRunsRoot(runs, join(runs, "..", "escape")), /Refusing/);
  assert.throws(() => assertInsideRunsRoot(runs, runs), /Refusing/);
  assert.equal(slugify("  My API!! "), "my-api");
  assert.equal(slugify("!!!"), "repo");
  assert.equal(compactTimestamp(new Date("2026-12-17T07:30:00.123Z")), "20261217T073000Z");
  assert.equal(findResumableRun(runs, EXPRESS_FIXTURE), undefined);
  mkdirSync(join(runs, "r1"), { recursive: true });
  writeJsonAtomic(join(runs, "r1", "run.json"), { runId: "r1", repoPath: EXPRESS_FIXTURE, createdAt: "1", status: "failed", epochId: "e1" });
  assert.equal(findResumableRun(runs, EXPRESS_FIXTURE), undefined, "no checkpoint, nothing to resume");
  writeJsonAtomic(join(runs, "r1", "checkpoint.json"), {});
  assert.equal(findResumableRun(runs, EXPRESS_FIXTURE)?.manifest.runId, "r1");
  assert.equal(findResumableRun(runs, EXPRESS_FIXTURE, "e2"), undefined);
});
