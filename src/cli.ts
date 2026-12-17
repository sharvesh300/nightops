import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { loadDotEnv, readConfig, type NightopsConfig } from "./config.ts";
import { acquireLock } from "./lock.ts";
import { describeModel } from "./model.ts";
import { listRuns } from "./persistence.ts";
import { initSchedule, tick } from "./schedule.ts";
import { createTeam, runPlanning, type PlanningResult } from "./team.ts";

const USAGE = `Nightops: backend performance discovery and test planning

Usage:
  npm start -- [--repo <path>] [--new]          plan a repository (resumes an unfinished run unless --new)
  npm run tick -- [--now <iso>]                  one nightly cron tick (see nightops.schedule.json)
  npm run schedule:init -- --repo <path> [--hour 2] [--now <iso>]
  npm run status                                 list runs under runs/`;

const OPTIONS = {
  repo: { type: "string" },
  new: { type: "boolean", default: false },
  now: { type: "string" },
  hour: { type: "string" },
  help: { type: "boolean", short: "h", default: false }
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

function parseNow(value: string | undefined): Date {
  if (value === undefined) return new Date();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`--now ${value} is not a date`);
  return date;
}

function display(config: NightopsConfig, path: string): string {
  const rel = relative(process.cwd(), path);
  return rel.startsWith("..") ? path : rel || ".";
}

function report(config: NightopsConfig, result: PlanningResult): number {
  const { manifest, runDir } = result;
  console.log(`${result.resumed ? "resumed" : "started"} run ${manifest.runId}: ${manifest.status} (attempt ${manifest.attempts})`);
  console.log(`  log:  ${display(config, join(runDir, "steps.log"))}`);
  if (manifest.status === "succeeded") console.log(`  plan: ${display(config, join(runDir, "test-plan.md"))}`);
  if (manifest.lastError !== undefined && manifest.status !== "succeeded") console.log(`  error: ${manifest.lastError}`);
  return manifest.status === "succeeded" ? 0 : 1;
}

async function withLock<T>(config: NightopsConfig, work: () => Promise<T>): Promise<T> {
  const release = acquireLock(join(config.runsDir, ".lock"));
  try {
    return await work();
  } finally {
    release();
  }
}

async function plan(config: NightopsConfig, values: Values): Promise<number> {
  const repoPath = values.repo ?? config.repoPath;
  if (repoPath === undefined) throw new Error("No repository: pass --repo <path> or set NIGHTOPS_REPO_PATH in .env");
  console.log(`model: ${describeModel(config.model)}`);
  const team = createTeam(config);
  const result = await withLock(config, () => runPlanning(config, team, { repoPath, fresh: values.new }));
  return report(config, result);
}

async function runTick(config: NightopsConfig, values: Values): Promise<number> {
  const team = createTeam(config);
  const outcome = await withLock(config, () => tick(config, team, parseNow(values.now)));
  if (outcome.kind === "not_due") {
    console.log(`not due; next run at ${outcome.dueAt}`);
    return 0;
  }
  if (outcome.kind === "gave_up") {
    console.log(`epoch ${outcome.epochId} failed ${outcome.attempts} times; not retrying. Inspect ${display(config, outcome.runDir)}`);
    return 2;
  }
  console.log(`epoch ${outcome.epochId}; lastRunAt ${outcome.lastRunAt}`);
  return report(config, outcome.result);
}

function scheduleInit(config: NightopsConfig, values: Values): number {
  const repoPath = values.repo ?? config.repoPath;
  if (repoPath === undefined) throw new Error("schedule:init needs --repo <path> or NIGHTOPS_REPO_PATH");
  const schedule = initSchedule(config.scheduleFile, repoPath, {
    now: parseNow(values.now),
    ...(values.hour === undefined ? {} : { hourUtc: Number(values.hour) })
  });
  console.log(`schedule written to ${display(config, config.scheduleFile)}; lastRunAt ${schedule.lastRunAt}`);
  return 0;
}

function status(config: NightopsConfig): number {
  const runs = listRuns(config.runsDir);
  if (runs.length === 0) console.log("no runs yet");
  for (const { manifest } of runs) {
    const epoch = manifest.epochId === undefined ? "" : " epoch=" + manifest.epochId;
    console.log(`${manifest.runId}  ${manifest.status.padEnd(9)} attempts=${manifest.attempts}${epoch}`);
  }
  return 0;
}

export async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
  const command = positionals[0] ?? "plan";
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  loadDotEnv();
  const config = readConfig();
  switch (command) {
    case "plan":
      return plan(config, values);
    case "tick":
      return runTick(config, values);
    case "schedule-init":
      return scheduleInit(config, values);
    case "status":
      return status(config);
    default:
      console.error(USAGE);
      return 64;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`nightops: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
