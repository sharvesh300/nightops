import type {
  ConcernReport,
  DependencyReport,
  Endpoint,
  PerformanceConcern,
  PlanTargets,
  Scenario,
  SelectedEndpoint,
  Stage,
  TestPlan,
  Threshold
} from "../domain/types.ts";

export interface PlanInput {
  readonly repoName: string;
  readonly endpoints: readonly Endpoint[];
  readonly concerns: ConcernReport;
  readonly dependencies: Pick<DependencyReport, "hasDatastore" | "hasCache" | "hasQueue" | "byCategory">;
  readonly targets: PlanTargets;
}

const OPERATIONAL_PATH = /^\/(?:api\/)?(?:health|healthz|ready|readiness|live|liveness|metrics|status|ping|docs|swagger|openapi|redoc)\b/i;
const PATH_PARAM = /:\w+|\{\w+\}|<[\w:]+>/;
const READ_SHARE = 70;
const P99_FACTOR = 2.5;

export function buildTestPlan(input: PlanInput): TestPlan {
  const { targets } = input;
  const selected = selectEndpoints(input);
  return {
    version: 1,
    repoName: input.repoName,
    baseUrl: targets.baseUrl,
    endpoints: selected,
    scenarios: buildScenarios(targets.targetVus, input.dependencies),
    thresholds: buildThresholds(targets, selected, input.concerns.concerns),
    hypotheses: buildHypotheses(input.concerns.concerns),
    preconditions: buildPreconditions(input),
    outOfScope: [
      "Executing load (this version plans only; no traffic is sent).",
      "Monitoring/APM integration and server-side metric collection.",
      "Code changes or optimizations to the target repository.",
      "Deployment or environment provisioning."
    ]
  };
}

export function isReadMethod(method: Endpoint["method"]): boolean {
  return method === "GET" || method === "ANY";
}

function riskOf(endpoint: Endpoint, input: PlanInput): { score: number; reasons: string[] } {
  const reasons: string[] = [];
  let score = input.concerns.endpointRisk[endpoint.id] ?? 0;
  if (score > 0) reasons.push(`static concerns (risk ${score})`);
  if (!isReadMethod(endpoint.method)) {
    score += 2;
    reasons.push("write path");
  }
  if (PATH_PARAM.test(endpoint.path)) {
    score += 1;
    reasons.push("parameterized lookup");
  } else if (isReadMethod(endpoint.method)) {
    score += 1;
    reasons.push("collection read");
  }
  if (input.dependencies.hasDatastore) {
    score += 1;
    reasons.push("datastore-backed service");
  }
  return { score, reasons };
}

function selectEndpoints(input: PlanInput): SelectedEndpoint[] {
  const candidates = input.endpoints
    .filter((endpoint) => !OPERATIONAL_PATH.test(endpoint.path))
    .map((endpoint) => ({ endpoint, ...riskOf(endpoint, input) }))
    .sort((a, b) => b.score - a.score || a.endpoint.path.localeCompare(b.endpoint.path) || a.endpoint.method.localeCompare(b.endpoint.method))
    .slice(0, Math.max(1, input.targets.maxEndpoints));
  const reads = candidates.filter((c) => isReadMethod(c.endpoint.method));
  const writes = candidates.filter((c) => !isReadMethod(c.endpoint.method));
  let readShare = 100;
  if (reads.length === 0) readShare = 0;
  else if (writes.length > 0) readShare = READ_SHARE;
  const weights = new Map<string, number>([
    ...distribute(reads.map((c) => [c.endpoint.id, c.score + 1] as const), readShare),
    ...distribute(writes.map((c) => [c.endpoint.id, c.score + 1] as const), 100 - readShare)
  ]);
  return candidates.map(({ endpoint, score, reasons }) => ({
    endpointId: endpoint.id,
    method: endpoint.method,
    path: endpoint.path,
    weightPercent: weights.get(endpoint.id) ?? 0,
    riskScore: score,
    reasons
  }));
}

/** Splits `total` percent across items in proportion to their weight, using largest remainders so the parts sum exactly. */
export function distribute(items: ReadonlyArray<readonly [string, number]>, total: number): Map<string, number> {
  const result = new Map<string, number>();
  if (items.length === 0 || total <= 0) return result;
  const sum = items.reduce((acc, [, weight]) => acc + weight, 0);
  const raw = items.map(([id, weight]) => ({ id, exact: (weight / sum) * total }));
  let assigned = 0;
  for (const item of raw) {
    const floor = Math.floor(item.exact);
    result.set(item.id, floor);
    assigned += floor;
  }
  const byRemainder = [...raw].sort((a, b) => (b.exact % 1) - (a.exact % 1));
  for (let i = 0; i < total - assigned; i++) {
    const id = byRemainder[i % byRemainder.length]!.id;
    result.set(id, (result.get(id) ?? 0) + 1);
  }
  return result;
}

function scenario(name: string, purpose: string, stages: readonly Stage[], optional = false): Scenario {
  return {
    name,
    purpose,
    executor: stages.length === 1 ? "constant-vus" : "ramping-vus",
    stages,
    peakVus: Math.max(...stages.map((stage) => stage.targetVus)),
    totalDurationSeconds: stages.reduce((acc, stage) => acc + stage.durationSeconds, 0),
    optional
  };
}

function buildScenarios(targetVus: number, deps: PlanInput["dependencies"]): Scenario[] {
  const target = Math.max(1, Math.round(targetVus));
  const low = Math.max(1, Math.ceil(target * 0.2));
  const scenarios = [
    scenario("smoke", "Verify every selected endpoint answers correctly with minimal load before anything heavier runs.", [{ durationSeconds: 60, targetVus: Math.min(2, target) }]),
    scenario("load", "Measure latency and error rate at the expected peak concurrency; this is the baseline for thresholds.", [
      { durationSeconds: 120, targetVus: target },
      { durationSeconds: 600, targetVus: target },
      { durationSeconds: 60, targetVus: 0 }
    ]),
    scenario("stress", "Step past the expected peak to find the concurrency where latency or errors break thresholds.", [
      { durationSeconds: 120, targetVus: target },
      { durationSeconds: 300, targetVus: target * 2 },
      { durationSeconds: 300, targetVus: target * 3 },
      { durationSeconds: 120, targetVus: 0 }
    ]),
    scenario(
      "spike",
      "Check recovery from a sudden burst: queueing, autoscaling lag and connection-pool saturation.",
      [
        { durationSeconds: 60, targetVus: low },
        { durationSeconds: 10, targetVus: target * 3 },
        { durationSeconds: 120, targetVus: target * 3 },
        { durationSeconds: 10, targetVus: low },
        { durationSeconds: 60, targetVus: 0 }
      ],
      true
    )
  ];
  if (deps.hasDatastore || deps.hasQueue || deps.hasCache) {
    scenarios.push(
      scenario(
        "soak",
        "Hold moderate load for an hour to surface leaks, connection-pool exhaustion and queue backlog that short runs miss.",
        [
          { durationSeconds: 300, targetVus: Math.max(1, Math.round(target * 0.6)) },
          { durationSeconds: 3600, targetVus: Math.max(1, Math.round(target * 0.6)) },
          { durationSeconds: 120, targetVus: 0 }
        ],
        true
      )
    );
  }
  return scenarios;
}

function buildThresholds(targets: PlanTargets, selected: readonly SelectedEndpoint[], concerns: readonly PerformanceConcern[]): Threshold[] {
  const thresholds: Threshold[] = [
    { metric: "http_req_failed", condition: `rate<${targets.errorRate}`, scope: "all requests" },
    { metric: "checks", condition: "rate>0.99", scope: "all response checks" }
  ];
  if (selected.some((endpoint) => isReadMethod(endpoint.method))) {
    thresholds.push(
      { metric: "http_req_duration", condition: `p(95)<${targets.readP95Ms}`, scope: "class:read" },
      { metric: "http_req_duration", condition: `p(99)<${Math.round(targets.readP95Ms * P99_FACTOR)}`, scope: "class:read" }
    );
  }
  if (selected.some((endpoint) => !isReadMethod(endpoint.method))) {
    thresholds.push(
      { metric: "http_req_duration", condition: `p(95)<${targets.writeP95Ms}`, scope: "class:write" },
      { metric: "http_req_duration", condition: `p(99)<${Math.round(targets.writeP95Ms * P99_FACTOR)}`, scope: "class:write" }
    );
  }
  const flagged = new Set(concerns.filter((c) => c.severity === "high").flatMap((c) => c.endpointIds));
  for (const endpoint of selected.filter((e) => flagged.has(e.endpointId))) {
    const p95 = isReadMethod(endpoint.method) ? targets.readP95Ms : targets.writeP95Ms;
    thresholds.push({ metric: "http_req_duration", condition: `p(95)<${p95}`, scope: `endpoint:${endpoint.endpointId}` });
  }
  return thresholds;
}

function buildHypotheses(concerns: readonly PerformanceConcern[]): string[] {
  const ranked = [...concerns].sort((a, b) => severityRank(a) - severityRank(b)).slice(0, 8);
  return ranked.map((c) => {
    const where = c.line > 0 ? `${c.file}:${c.line}` : c.file;
    const target = c.endpointIds.length > 0 ? c.endpointIds.slice(0, 3).join(", ") : "the affected handlers";
    return `[${c.id} ${c.severity}] ${c.title} at ${where}. If real, ${target} should degrade first as VUs rise: compare their p95/p99 against the class threshold in the stress scenario.`;
  });
}

function severityRank(concern: PerformanceConcern): number {
  if (concern.severity === "high") return 0;
  return concern.severity === "medium" ? 1 : 2;
}

function buildPreconditions(input: PlanInput): string[] {
  const conditions = [
    `Run against a dedicated, production-like test environment at ${input.targets.baseUrl}; never against production.`,
    "Record the build/commit under test and the environment size so results are comparable night to night."
  ];
  if (input.endpoints.some((endpoint) => PATH_PARAM.test(endpoint.path))) {
    conditions.push("Seed realistic test data and a pool of valid ids for parameterized paths.");
  }
  const auth = input.dependencies.byCategory["auth-crypto"] ?? [];
  if (auth.length > 0 || input.endpoints.some((endpoint) => /login|auth|token|session/i.test(endpoint.path))) {
    conditions.push(`Provision test credentials/tokens (auth libraries detected: ${auth.join(", ") || "auth routes"}) and keep them out of the plan files.`);
  }
  if ((input.dependencies.byCategory.observability ?? []).length === 0) {
    conditions.push("No server-side metrics library was found: add resource and datastore metrics before load runs, or bottlenecks will be visible only as client latency.");
  }
  conditions.push("Confirm rate limiting and WAF rules will not throttle the load generator, or account for them in thresholds.");
  return conditions;
}
