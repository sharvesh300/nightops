import { readFileSync } from "node:fs";
import type { AgentSpec } from "@future-agi/omega-core";
import { MODEL_ID } from "./model.ts";

/** The portable specs in agents/*.agent.json are the source of truth; only the model id is bound at runtime. */
function loadSpec(name: string): AgentSpec {
  const spec = JSON.parse(readFileSync(new URL(`../agents/${name}.agent.json`, import.meta.url), "utf8")) as AgentSpec;
  return { ...spec, model: MODEL_ID, tools: [] };
}

export function repoScoutSpec(): AgentSpec {
  return loadSpec("repo-scout");
}

export function perfPlannerSpec(): AgentSpec {
  return loadSpec("perf-planner");
}
