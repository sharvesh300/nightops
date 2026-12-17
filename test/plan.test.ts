import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ConcernReport, Endpoint, PlanTargets } from "../src/domain/types.ts";
import { analyzeDependencies } from "../src/tools/analyze-dependencies.ts";
import { buildTestPlan, distribute, type PlanInput } from "../src/tools/build-test-plan.ts";
import { detectConcerns } from "../src/tools/detect-concerns.ts";
import { mapEndpoints } from "../src/tools/map-endpoints.ts";
import { scanRepository } from "../src/tools/scan-repository.ts";
import { renderMarkdown, writeArtifacts } from "../src/tools/write-artifacts.ts";
import { EXPRESS_FIXTURE, tempDir } from "./helpers/harness.ts";

const TARGETS: PlanTargets = { baseUrl: "http://staging:8080", targetVus: 40, maxEndpoints: 8, readP95Ms: 250, writeP95Ms: 500, errorRate: 0.02 };

function expressInput(targets: PlanTargets = TARGETS): PlanInput & { scan: ReturnType<typeof scanRepository> } {
  const scan = scanRepository(EXPRESS_FIXTURE);
  const endpoints = mapEndpoints(scan);
  const dependencies = analyzeDependencies(scan);
  return { scan, repoName: scan.repoName, endpoints, dependencies, concerns: detectConcerns(scan, endpoints, dependencies), targets };
}

const NO_CONCERNS: ConcernReport = { concerns: [], countsBySeverity: { high: 0, medium: 0, low: 0 }, endpointRisk: {} };
const NO_DEPS = { hasDatastore: false, hasCache: false, hasQueue: false, byCategory: {} };
const endpoint = (method: Endpoint["method"], path: string): Endpoint => ({ id: `${method} ${path}`, method, path, framework: "x", file: "a.js", line: 1 });

test("the plan selects risky endpoints, excludes operational ones, and weights reads 70 / writes 30", () => {
  const plan = buildTestPlan(expressInput());
  assert.deepEqual(plan.endpoints.map((e) => e.endpointId), ["GET /api/orders", "GET /api/users/:id", "POST /auth/login", "POST /api/orders", "GET /api/users"]);
  assert.ok(!plan.endpoints.some((e) => e.path === "/health"));
  const total = (filter: (e: (typeof plan.endpoints)[number]) => boolean): number => plan.endpoints.filter(filter).reduce((acc, e) => acc + e.weightPercent, 0);
  assert.equal(total(() => true), 100);
  assert.equal(total((e) => e.method === "GET"), 70);
  assert.ok(plan.endpoints[0]?.reasons.includes("datastore-backed service"));
});

test("scenarios scale with target VUs; soak appears only for stateful backends", () => {
  const plan = buildTestPlan(expressInput());
  assert.deepEqual(plan.scenarios.map((s) => [s.name, s.peakVus, s.totalDurationSeconds, s.optional]), [
    ["smoke", 2, 60, false],
    ["load", 40, 780, false],
    ["stress", 120, 840, false],
    ["spike", 120, 260, true],
    ["soak", 24, 4020, true]
  ]);
  assert.equal(plan.scenarios[0]?.executor, "constant-vus");
  const stateless = buildTestPlan({ repoName: "x", endpoints: [endpoint("GET", "/a")], concerns: NO_CONCERNS, dependencies: NO_DEPS, targets: { ...TARGETS, targetVus: 1 } });
  assert.deepEqual(stateless.scenarios.map((s) => s.name), ["smoke", "load", "stress", "spike"]);
  assert.equal(stateless.scenarios[0]?.peakVus, 1);
});

test("thresholds follow the configured targets and add per-endpoint checks for high-severity concerns", () => {
  const plan = buildTestPlan(expressInput());
  assert.deepEqual(plan.thresholds.map((t) => `${t.metric} ${t.condition} ${t.scope}`), [
    "http_req_failed rate<0.02 all requests",
    "checks rate>0.99 all response checks",
    "http_req_duration p(95)<250 class:read",
    "http_req_duration p(99)<625 class:read",
    "http_req_duration p(95)<500 class:write",
    "http_req_duration p(99)<1250 class:write",
    "http_req_duration p(95)<250 endpoint:GET /api/orders",
    "http_req_duration p(95)<250 endpoint:GET /api/users/:id",
    "http_req_duration p(95)<500 endpoint:POST /auth/login"
  ]);
});

test("hypotheses, preconditions and out-of-scope items are explicit", () => {
  const plan = buildTestPlan(expressInput());
  assert.match(plan.hypotheses[0] ?? "", /^\[C002 high\] .* at src\/app\.js:12\. If real, POST \/auth\/login should degrade first/);
  assert.equal(plan.hypotheses.length, 7);
  assert.ok(plan.preconditions.some((p) => p.includes("http://staging:8080")));
  assert.ok(plan.preconditions.some((p) => p.includes("bcrypt, jsonwebtoken")));
  assert.ok(plan.preconditions.some((p) => p.startsWith("No server-side metrics library")));
  assert.ok(plan.outOfScope.some((p) => p.startsWith("Executing load")));
});

test("write-only and read-only APIs get one threshold class each", () => {
  const writes = buildTestPlan({ repoName: "x", endpoints: [endpoint("POST", "/a"), endpoint("DELETE", "/a/:id")], concerns: NO_CONCERNS, dependencies: NO_DEPS, targets: TARGETS });
  assert.equal(writes.endpoints.reduce((acc, e) => acc + e.weightPercent, 0), 100);
  assert.ok(!writes.thresholds.some((t) => t.scope === "class:read"));
  const reads = buildTestPlan({ repoName: "x", endpoints: [endpoint("GET", "/login")], concerns: NO_CONCERNS, dependencies: { ...NO_DEPS, byCategory: { observability: ["pino"] } }, targets: TARGETS });
  assert.ok(!reads.thresholds.some((t) => t.scope === "class:write"));
  assert.ok(reads.preconditions.some((p) => p.includes("auth routes")));
  assert.ok(!reads.preconditions.some((p) => p.startsWith("No server-side metrics")));
});

test("distribute splits a percentage exactly", () => {
  assert.deepEqual([...distribute([["a", 1], ["b", 1], ["c", 1]], 100)], [["a", 34], ["b", 33], ["c", 33]]);
  assert.equal(distribute([], 100).size, 0);
  assert.equal(distribute([["a", 1]], 0).size, 0);
});

test("artifacts are written to the run folder, with echo narratives replaced by a note", () => {
  const input = expressInput();
  const runDir = tempDir("artifacts");
  const plan = buildTestPlan(input);
  const result = writeArtifacts({ runDir, scan: input.scan, endpoints: input.endpoints, dependencies: analyzeDependencies(input.scan), concerns: input.concerns, plan, scoutBrief: "Echo: prompt", plannerReview: "Plan is ready | ship it" });
  assert.deepEqual(result.files, ["discovery.json", "test-plan.json", "test-plan.md"]);
  const markdown = readFileSync(join(runDir, "test-plan.md"), "utf8");
  assert.match(markdown, /^# Performance test plan: express-api$/m);
  assert.match(markdown, /_Skipped: the run used the keyless `echo` model/);
  assert.match(markdown, /Plan is ready \| ship it/);
  assert.match(markdown, /\| stress \| 120 \| 14m \| 2m→40, 5m→80, 5m→120, 2m→0 \| no \|/);
  assert.match(markdown, /\| spike \| 120 \| 4m20s \|/);
  const saved = JSON.parse(readFileSync(join(runDir, "test-plan.json"), "utf8")) as { plannerReview: string; scenarios: unknown[] };
  assert.equal(saved.plannerReview, "Plan is ready | ship it");
  const discovery = JSON.parse(readFileSync(join(runDir, "discovery.json"), "utf8")) as { repository: Record<string, unknown> };
  assert.equal(discovery.repository.sourceFiles, undefined);
  const empty = renderMarkdown({ runDir, scan: { ...input.scan, languages: {}, frameworks: [] }, endpoints: [], dependencies: { ...analyzeDependencies(input.scan), byCategory: {} }, concerns: NO_CONCERNS, plan: { ...plan, hypotheses: [] }, scoutBrief: "", plannerReview: "" });
  assert.match(empty, /Languages: none detected/);
  assert.match(empty, /No static concerns were found/);
});
