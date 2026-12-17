import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@future-agi/omega-core";
import { readConfig, type NightopsConfig } from "../../src/config.ts";
import { createTools } from "../../src/tools/index.ts";

export const TEST_ROOT = fileURLToPath(new URL("..", import.meta.url));
export const EXPRESS_FIXTURE = join(TEST_ROOT, "fixtures", "express-api");
export const FASTAPI_FIXTURE = join(TEST_ROOT, "fixtures", "fastapi-app");

/** A fresh directory under test/.tmp (kept inside the project rather than the shared system temp dir). */
export function tempDir(prefix: string): string {
  const base = join(TEST_ROOT, ".tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `${prefix}-`));
}

export function testConfig(dir: string, env: Record<string, string> = {}): NightopsConfig {
  return readConfig({ NIGHTOPS_RUNS_DIR: join(dir, "runs"), NIGHTOPS_SCHEDULE_FILE: join(dir, "nightops.schedule.json"), ...env }, dir);
}

/**
 * The real tools, each appending its name to `counterFile` before it runs, so a test can count how
 * often a step executed. `hangAt` makes that tool never return (the crash test kills the process there);
 * `failAt` makes it throw.
 */
export function countingTools(runsDir: string, counterFile: string, options: { hangAt?: string; failAt?: string } = {}): ToolDefinition[] {
  return createTools(runsDir).map((definition) => ({
    ...definition,
    async execute(input, context) {
      appendFileSync(counterFile, `${definition.name}\n`);
      if (definition.name === options.hangAt) await new Promise(() => setInterval(() => undefined, 1000));
      if (definition.name === options.failAt) throw new Error(`${definition.name} failed on purpose`);
      return definition.execute(input, context);
    }
  }));
}

export function readCounts(counterFile: string): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!existsSync(counterFile)) return counts;
  for (const name of readFileSync(counterFile, "utf8").split("\n").filter(Boolean)) counts[name] = (counts[name] ?? 0) + 1;
  return counts;
}
