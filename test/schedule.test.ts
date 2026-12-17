import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { listRuns } from "../src/persistence.ts";
import { dueState, initSchedule, readSchedule, tick } from "../src/schedule.ts";
import { createTeam } from "../src/team.ts";
import { EXPRESS_FIXTURE, countingTools, tempDir, testConfig } from "./helpers/harness.ts";

test("init anchors lastRunAt at the latest 02:00 UTC that has passed and never overwrites", () => {
  const dir = tempDir("init");
  const config = testConfig(dir);
  assert.equal(initSchedule(config.scheduleFile, EXPRESS_FIXTURE, { now: new Date("2026-12-13T15:00:00Z") }).lastRunAt, "2026-12-13T02:00:00.000Z");
  assert.throws(() => initSchedule(config.scheduleFile, EXPRESS_FIXTURE), /already exists/);
  const early = testConfig(tempDir("init-early"));
  assert.equal(initSchedule(early.scheduleFile, EXPRESS_FIXTURE, { now: new Date("2026-12-13T01:59:59Z") }).lastRunAt, "2026-12-12T02:00:00.000Z");
  assert.throws(() => initSchedule(join(dir, "other.json"), EXPRESS_FIXTURE, { hourUtc: 24 }), /0-23/);
  assert.throws(() => readSchedule(join(dir, "missing.json")), /schedule:init/);
});

test("the epoch is the due time, not the firing time", () => {
  const schedule = { scheduleId: "s", repoPath: "/r", cadence: "daily" as const, lastRunAt: "2026-12-13T02:00:00.000Z" };
  assert.deepEqual(dueState(schedule, new Date("2026-12-14T01:59:00Z")), { due: false, dueAt: "2026-12-14T02:00:00.000Z", epochId: "nightly-20261214T020000Z" });
  assert.equal(dueState(schedule, new Date("2026-12-14T02:15:00Z")).epochId, "nightly-20261214T020000Z");
  assert.throws(() => dueState({ ...schedule, lastRunAt: "nope" }, new Date()), /not a date/);
});

test("two nights on a simulated clock: each night runs once and lastRunAt follows the due time", async () => {
  const dir = tempDir("nights");
  const config = testConfig(dir);
  initSchedule(config.scheduleFile, EXPRESS_FIXTURE, { now: new Date("2026-12-13T15:00:00Z") });
  const team = createTeam(config, { memory: false });

  assert.equal((await tick(config, team, new Date("2026-12-13T15:15:00Z"))).kind, "not_due");
  const night1 = await tick(config, team, new Date("2026-12-14T02:00:07Z"));
  assert.equal(night1.kind, "ran");
  assert.equal(night1.kind === "ran" && night1.result.manifest.status, "succeeded");
  assert.equal(readSchedule(config.scheduleFile).lastRunAt, "2026-12-14T02:00:00.000Z");
  // A repeated firing the same night finds nothing due.
  assert.equal((await tick(config, team, new Date("2026-12-14T02:15:00Z"))).kind, "not_due");
  const night2 = await tick(config, team, new Date("2026-12-15T02:15:00Z"));
  assert.equal(night2.kind === "ran" && night2.epochId, "nightly-20261215T020000Z");
  assert.deepEqual(listRuns(config.runsDir).map((run) => run.manifest.epochId), ["nightly-20261214T020000Z", "nightly-20261215T020000Z"]);
  const log = readFileSync(join(config.runsDir, "schedule.log"), "utf8");
  assert.match(log, /^2026-12-13T15:15:00\.000Z not due; next run at 2026-12-14T02:00:00\.000Z$/m);
  assert.match(log, /epoch nightly-20261214T020000Z succeeded; lastRunAt 2026-12-14T02:00:00\.000Z/);
});

test("a failing night is resumed by later ticks, then given up on after three attempts", async () => {
  const dir = tempDir("failing");
  const config = testConfig(dir);
  initSchedule(config.scheduleFile, EXPRESS_FIXTURE, { now: new Date("2026-12-13T15:00:00Z") });
  const team = createTeam(config, { memory: false, tools: countingTools(config.runsDir, join(dir, "calls.log"), { failAt: "scan_repository" }) });
  for (const [index, at] of ["2026-12-14T02:00:00Z", "2026-12-14T02:15:00Z", "2026-12-14T02:30:00Z"].entries()) {
    const outcome = await tick(config, team, new Date(at));
    assert.equal(outcome.kind, "ran");
    assert.equal(outcome.kind === "ran" && outcome.result.manifest.attempts, index + 1);
    assert.equal(outcome.kind === "ran" && outcome.lastRunAt, "2026-12-13T02:00:00.000Z", "a failed night does not advance lastRunAt");
  }
  assert.equal(listRuns(config.runsDir).length, 1, "the same night's run is resumed, not duplicated");
  const fourth = await tick(config, team, new Date("2026-12-14T02:45:00Z"));
  assert.deepEqual(fourth.kind === "gave_up" && [fourth.epochId, fourth.attempts], ["nightly-20261214T020000Z", 3]);
});

test("missed nights are caught up one per tick, oldest first", async () => {
  const dir = tempDir("catchup");
  const config = testConfig(dir);
  initSchedule(config.scheduleFile, EXPRESS_FIXTURE, { now: new Date("2026-12-10T03:00:00Z") });
  const team = createTeam(config, { memory: false });
  const first = await tick(config, team, new Date("2026-12-13T03:00:00Z"));
  const second = await tick(config, team, new Date("2026-12-13T03:15:00Z"));
  assert.deepEqual([first, second].map((o) => o.kind === "ran" && o.epochId), ["nightly-20261211T020000Z", "nightly-20261212T020000Z"]);
});
