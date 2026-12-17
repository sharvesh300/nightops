/**
 * Regenerates the portable Omega artifacts from the code, so they cannot drift from it:
 *   - omega.workflow.json      the team workflow, with both agent specs inlined (model "echo")
 *   - omega.capabilities.json  declarations of the six tools omega.agent.json names
 * and checks that omega.agent.json names exactly the tools the code implements.
 *
 *   npm run omega:sync          write the files
 *   npm run omega:sync -- --check   fail if they are out of date (CI)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentSpec } from "@future-agi/omega-core";
import { PROJECT_ROOT } from "../src/config.ts";
import { createTools, TOOL_NAMES } from "../src/tools/index.ts";
import { teamWorkflow } from "../src/workflow.ts";

const readJson = (file: string): unknown => JSON.parse(readFileSync(join(PROJECT_ROOT, file), "utf8"));
const portableSpec = (name: string): AgentSpec => readJson(`agents/${name}.agent.json`) as AgentSpec;

const workflow = teamWorkflow(portableSpec("repo-scout"), portableSpec("perf-planner"), { inline: true });
const workflowJson = {
  ...workflow,
  metadata: { source: "scripts/sync-omega.ts", agents: ["repo-scout", "perf-planner"], tools: [...TOOL_NAMES], omegaSchemaVersion: "2026-05-25", omegaSchemaArtifactKind: "workflow" }
};

const capabilities = {
  protocol: "omega-project-capabilities/v0",
  metadata: {
    source: "scripts/sync-omega.ts",
    agentId: "nightops",
    note: "Declarations of the tools omega.agent.json names, generated from src/tools. The omega CLI runs declared tools as stubs; the real implementations run through the SDK (npm start)."
  },
  tools: createTools(join(PROJECT_ROOT, "runs")).map((definition) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: definition.inputSchema,
    annotations: definition.annotations
  })),
  skills: []
};

const outputs: Record<string, unknown> = { "omega.workflow.json": workflowJson, "omega.capabilities.json": capabilities };
const problems: string[] = [];

const agent = readJson("omega.agent.json") as AgentSpec;
const declared = [...(agent.tools ?? [])].sort((a, b) => a.localeCompare(b));
const implemented = [...TOOL_NAMES].sort((a, b) => a.localeCompare(b));
if (JSON.stringify(declared) !== JSON.stringify(implemented)) {
  problems.push(`omega.agent.json tools [${declared.join(", ")}] differ from src/tools [${implemented.join(", ")}]`);
}

const check = process.argv.includes("--check");
for (const [file, value] of Object.entries(outputs)) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  if (check) {
    if (readFileSync(join(PROJECT_ROOT, file), "utf8") !== text) problems.push(`${file} is out of date: run npm run omega:sync`);
  } else {
    writeFileSync(join(PROJECT_ROOT, file), text);
    console.log(`wrote ${file}`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exitCode = 1;
}
