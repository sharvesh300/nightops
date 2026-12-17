import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { NightopsConfig } from "./config.ts";
import { compactTimestamp, findResumableRun, readJson, writeJsonAtomic } from "./persistence.ts";
import { runPlanning, type PlanningResult, type Team } from "./team.ts";

/**
 * Nightly scheduling, following cookbook 41: the schedule file is the cron job's memory. A night's
 * epoch id comes from the time it was due, not the time cron fired, so repeated or late firings name
 * the same night. `lastRunAt` advances only after that night's run succeeds, so a failed or killed
 * night is resumed by the next tick, and missed nights are caught up one per tick, oldest first.
 */
export interface NightlySchedule {
  readonly scheduleId: string;
  readonly repoPath: string;
  readonly cadence: "daily";
  readonly lastRunAt: string;
}

export const DAY_MS = 24 * 60 * 60 * 1000;
/** After this many attempts at one night, ticks stop retrying it until someone looks. */
export const MAX_ATTEMPTS_PER_NIGHT = 3;

export function readSchedule(file: string): NightlySchedule {
  if (!existsSync(file)) throw new Error(`No schedule at ${file}. Create one with: npm run schedule:init -- --repo <path>`);
  return readJson<NightlySchedule>(file);
}

/** Creates the schedule with lastRunAt at the latest `hourUtc`:00 UTC at or before `now`, so no past night is replayed. */
export function initSchedule(file: string, repoPath: string, options: { now?: Date; hourUtc?: number } = {}): NightlySchedule {
  if (existsSync(file)) throw new Error(`${file} already exists; edit its lastRunAt instead of re-initialising`);
  const hour = options.hourUtc ?? 2;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new Error(`--hour must be 0-23, got ${hour}`);
  const now = options.now ?? new Date();
  const anchor = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour);
  const lastRunAt = new Date(anchor <= now.getTime() ? anchor : anchor - DAY_MS).toISOString();
  const schedule: NightlySchedule = { scheduleId: "nightops-nightly", repoPath: resolve(repoPath), cadence: "daily", lastRunAt };
  writeJsonAtomic(file, schedule);
  return schedule;
}

export interface DueState {
  readonly due: boolean;
  readonly dueAt: string;
  readonly epochId: string;
}

export function dueState(schedule: NightlySchedule, now: Date): DueState {
  const last = Date.parse(schedule.lastRunAt);
  if (Number.isNaN(last)) throw new Error(`lastRunAt is not a date: ${schedule.lastRunAt}`);
  const dueAt = new Date(last + DAY_MS);
  return { due: now.getTime() >= dueAt.getTime(), dueAt: dueAt.toISOString(), epochId: `nightly-${compactTimestamp(dueAt)}` };
}

export type TickOutcome =
  | { readonly kind: "not_due"; readonly dueAt: string }
  | { readonly kind: "gave_up"; readonly epochId: string; readonly runDir: string; readonly attempts: number }
  | { readonly kind: "ran"; readonly epochId: string; readonly result: PlanningResult; readonly lastRunAt: string };

/** One cron tick: run (or resume) tonight's planning if it is due, then advance lastRunAt on success. */
export async function tick(config: NightopsConfig, team: Team, now = new Date()): Promise<TickOutcome> {
  const schedule = readSchedule(config.scheduleFile);
  const state = dueState(schedule, now);
  if (!state.due) {
    scheduleLog(config, now, `not due; next run at ${state.dueAt}`);
    return { kind: "not_due", dueAt: state.dueAt };
  }
  const previous = findResumableRun(config.runsDir, schedule.repoPath, state.epochId);
  if (previous !== undefined && previous.manifest.attempts >= MAX_ATTEMPTS_PER_NIGHT) {
    scheduleLog(config, now, `epoch ${state.epochId} failed ${previous.manifest.attempts} times; not retrying (see ${previous.runDir}/steps.log)`);
    return { kind: "gave_up", epochId: state.epochId, runDir: previous.runDir, attempts: previous.manifest.attempts };
  }
  scheduleLog(config, now, `epoch ${state.epochId} due; ${previous === undefined ? "starting" : "resuming"} run`);
  const result = await runPlanning(config, team, { repoPath: schedule.repoPath, epochId: state.epochId, now });
  let lastRunAt = schedule.lastRunAt;
  if (result.manifest.status === "succeeded") {
    lastRunAt = state.dueAt;
    writeJsonAtomic(config.scheduleFile, { ...schedule, lastRunAt });
  }
  scheduleLog(config, new Date(), `epoch ${state.epochId} ${result.manifest.status}; lastRunAt ${lastRunAt}; run ${result.runDir}`);
  return { kind: "ran", epochId: state.epochId, result, lastRunAt };
}

function scheduleLog(config: NightopsConfig, at: Date, message: string): void {
  mkdirSync(config.runsDir, { recursive: true });
  appendFileSync(join(config.runsDir, "schedule.log"), `${at.toISOString()} ${message}\n`);
}
