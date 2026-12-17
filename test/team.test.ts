import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelRequest } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { perfPlannerSpec, repoScoutSpec } from "../src/agents.ts";
import { createModel, describeModel, MODEL_ID } from "../src/model.ts";
import { createMemory, createTeam, runPlanning } from "../src/team.ts";
import { TOOL_NAMES } from "../src/tools/index.ts";
import { teamWorkflow } from "../src/workflow.ts";
import { EXPRESS_FIXTURE, tempDir, testConfig } from "./helpers/harness.ts";

const lastUser = (request: ModelRequest): string => {
  const message = request.messages.findLast((m) => m.role === "user");
  return typeof message?.content === "string" ? message.content : JSON.stringify(message?.content);
};

test("the planner works from the scout's brief, and neither agent is offered tools", async () => {
  const dir = tempDir("team");
  const config = testConfig(dir);
  const model = functionModel({
    id: MODEL_ID,
    respond: (request) => {
      const prompt = lastUser(request);
      if (prompt.startsWith("Write the discovery brief")) return { content: "BRIEF: GET /api/orders has an N+1 (C003)." };
      return { content: `REVIEW: ready. Saw brief=${prompt.includes("BRIEF: GET /api/orders has an N+1 (C003).")}` };
    }
  });
  const result = await runPlanning(config, createTeam(config, { model, memory: false }), { repoPath: EXPRESS_FIXTURE });
  assert.equal(result.manifest.status, "succeeded");
  assert.equal(model.calls, 2);
  assert.deepEqual(model.requests.map((request) => request.tools ?? []), [[], []]);

  const scoutPrompt = lastUser(model.requests[0]!);
  assert.match(scoutPrompt, /repository express-api/);
  assert.match(scoutPrompt, /n-plus-one/);
  assert.match(scoutPrompt, /GET \/api\/users\/:id/);
  assert.match(lastUser(model.requests[1]!), /"scenarios"/);

  const markdown = readFileSync(join(result.runDir, "test-plan.md"), "utf8");
  assert.match(markdown, /BRIEF: GET \/api\/orders has an N\+1 \(C003\)\./);
  assert.match(markdown, /REVIEW: ready\. Saw brief=true/);
  assert.deepEqual(result.output?.output, { files: ["discovery.json", "test-plan.json", "test-plan.md"] });
});

test("agent specs come from agents/*.agent.json with the model id bound at runtime", () => {
  const scout = repoScoutSpec();
  const planner = perfPlannerSpec();
  assert.deepEqual([scout.id, planner.id], ["repo-scout", "perf-planner"]);
  assert.equal(scout.model, MODEL_ID);
  assert.deepEqual(planner.tools, []);
  const workflow = teamWorkflow(scout, planner);
  const toolNodes = workflow.nodes.filter((node) => node.kind === "tool").map((node) => node.id);
  assert.deepEqual(toolNodes, [...TOOL_NAMES]);
});

test("model selection: echo without OMEGA_MODEL, an OpenAI-compatible provider with it", () => {
  assert.equal(createModel({ model: "", baseUrl: "https://api.openai.com/v1" }).id, MODEL_ID);
  assert.equal(describeModel({ model: "", baseUrl: "https://api.openai.com/v1" }), "echo (keyless)");
  const hosted = createModel({ model: "gpt-4o-mini", baseUrl: "https://openrouter.ai/api/v1", apiKey: "test-key" });
  assert.equal(hosted.id, MODEL_ID);
  assert.equal(describeModel({ model: "gpt-4o-mini", baseUrl: "https://openrouter.ai/api/v1" }), "gpt-4o-mini via openrouter.ai");
});

test("the default memory store is an encrypted file with its key beside it", async () => {
  const dir = tempDir("memory");
  const config = testConfig(dir, { NIGHTOPS_MEMORY_FILE: join(dir, "mem", "nightops.memory.json") });
  const result = await runPlanning(config, createTeam(config), { repoPath: EXPRESS_FIXTURE });
  assert.equal(result.manifest.status, "succeeded");
  assert.ok(existsSync(config.memoryFile), "the agents wrote memory");
  assert.ok(existsSync(`${config.memoryFile}.key`));
  assert.doesNotMatch(readFileSync(config.memoryFile, "utf8"), /express-api/, "memory is sealed at rest");
  assert.ok(createMemory(join(dir, "other", "m.json")));
});
