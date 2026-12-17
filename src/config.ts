import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PlanTargets } from "./domain/types.ts";

export const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));

export interface ModelConfig {
  /** Empty means the keyless echo model. */
  readonly model: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
}

export interface NightopsConfig {
  readonly repoPath?: string;
  readonly runsDir: string;
  readonly memoryFile: string;
  readonly scheduleFile: string;
  readonly model: ModelConfig;
  readonly targets: PlanTargets;
}

export type Env = Readonly<Record<string, string | undefined>>;

/** Loads `.env` from the project root into process.env (existing variables win), once. */
export function loadDotEnv(root = PROJECT_ROOT): void {
  const file = join(root, ".env");
  if (existsSync(file)) process.loadEnvFile(file);
}

function text(env: Env, key: string): string | undefined {
  const value = env[key]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

function positiveNumber(env: Env, key: string, fallback: number): number {
  const raw = text(env, key);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${key} must be a positive number, got "${raw}"`);
  return value;
}

export function readConfig(env: Env = process.env, root = PROJECT_ROOT): NightopsConfig {
  const fromRoot = (value: string): string => resolve(root, value);
  const errorRate = positiveNumber(env, "NIGHTOPS_ERROR_RATE", 0.01);
  if (errorRate >= 1) throw new Error("NIGHTOPS_ERROR_RATE is a fraction: use 0.01 for 1%");
  const repoPath = text(env, "NIGHTOPS_REPO_PATH");
  const apiKey = text(env, "OMEGA_MODEL_API_KEY");
  return {
    ...(repoPath === undefined ? {} : { repoPath: fromRoot(repoPath) }),
    runsDir: fromRoot(text(env, "NIGHTOPS_RUNS_DIR") ?? "runs"),
    memoryFile: fromRoot(text(env, "NIGHTOPS_MEMORY_FILE") ?? ".omega/memory/nightops.memory.json"),
    scheduleFile: fromRoot(text(env, "NIGHTOPS_SCHEDULE_FILE") ?? "nightops.schedule.json"),
    model: {
      model: text(env, "OMEGA_MODEL") ?? "",
      baseUrl: text(env, "OMEGA_MODEL_BASE_URL") ?? "https://api.openai.com/v1",
      ...(apiKey === undefined ? {} : { apiKey })
    },
    targets: {
      baseUrl: text(env, "NIGHTOPS_TARGET_BASE_URL") ?? "http://localhost:3000",
      targetVus: Math.round(positiveNumber(env, "NIGHTOPS_TARGET_VUS", 50)),
      maxEndpoints: Math.round(positiveNumber(env, "NIGHTOPS_MAX_ENDPOINTS", 8)),
      readP95Ms: positiveNumber(env, "NIGHTOPS_READ_P95_MS", 300),
      writeP95Ms: positiveNumber(env, "NIGHTOPS_WRITE_P95_MS", 600),
      errorRate
    }
  };
}
