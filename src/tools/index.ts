import { tool, type JsonObject, type JsonValue, type ToolDefinition } from "@future-agi/omega-core";
import type { ConcernReport, DependencyReport, Endpoint, PlanTargets, RepositoryScan, TestPlan } from "../domain/types.ts";
import { assertInsideRunsRoot } from "../persistence.ts";
import { analyzeDependencies } from "./analyze-dependencies.ts";
import { buildTestPlan } from "./build-test-plan.ts";
import { detectConcerns } from "./detect-concerns.ts";
import { mapEndpoints } from "./map-endpoints.ts";
import { scanRepository } from "./scan-repository.ts";
import { writeArtifacts } from "./write-artifacts.ts";

const ANY_OBJECT = { type: "object" } as const;
const ANY_ARRAY = { type: "array" } as const;

function objectSchema(properties: Record<string, JsonObject>): JsonObject {
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}

const READ_ONLY = {
  readOnly: true,
  destructive: false,
  idempotent: true,
  risk: "low",
  approval: { mode: "never", reason: "Reads the local repository only; no network, no writes." },
  provenance: { kind: "local", source: "nightops" }
} as const;

/** Tool results cross a checkpoint boundary as JSON; this narrows our typed results to the runtime's JSON type. */
function json(value: unknown): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** Arguments arrive as JSON from workflow templates, already checked against each tool's input schema. */
const as = {
  scan: (value: unknown) => value as RepositoryScan,
  endpoints: (value: unknown) => value as Endpoint[],
  dependencies: (value: unknown) => value as DependencyReport,
  concerns: (value: unknown) => value as ConcernReport,
  targets: (value: unknown) => value as PlanTargets,
  plan: (value: unknown) => value as TestPlan
};

function text(value: unknown, field: string): string {
  if (typeof value !== "string") throw new TypeError(`${field} must be a string`);
  return value;
}

export const TOOL_NAMES = [
  "scan_repository",
  "map_endpoints",
  "analyze_dependencies",
  "detect_concerns",
  "draft_test_plan",
  "write_artifacts"
] as const;

export function createTools(runsRoot: string): ToolDefinition[] {
  return [
    tool({
      name: "scan_repository",
      description: "Inventory a local backend repository: languages, frameworks, dependency manifests and source files.",
      inputSchema: objectSchema({ repoPath: { type: "string" } }),
      annotations: { title: "Scan repository", ...READ_ONLY },
      execute: ({ repoPath }) => json(scanRepository(text(repoPath, "repoPath")))
    }),
    tool({
      name: "map_endpoints",
      description: "Find the HTTP endpoints a repository declares (Express/Fastify/Koa, NestJS, FastAPI/Flask, Django, Spring, Go routers, Rails).",
      inputSchema: objectSchema({ scan: ANY_OBJECT }),
      annotations: { title: "Map endpoints", ...READ_ONLY },
      execute: ({ scan }) => json(mapEndpoints(as.scan(scan)))
    }),
    tool({
      name: "analyze_dependencies",
      description: "Parse dependency manifests and classify datastores, ORMs, caches, queues, HTTP clients and auth libraries.",
      inputSchema: objectSchema({ scan: ANY_OBJECT }),
      annotations: { title: "Analyze dependencies", ...READ_ONLY },
      execute: ({ scan }) => json(analyzeDependencies(as.scan(scan)))
    }),
    tool({
      name: "detect_concerns",
      description: "Flag likely performance concerns (N+1 access, blocking I/O, unbounded queries, missing timeouts) with file:line evidence.",
      inputSchema: objectSchema({ scan: ANY_OBJECT, endpoints: ANY_ARRAY, dependencies: ANY_OBJECT }),
      annotations: { title: "Detect performance concerns", ...READ_ONLY },
      execute: ({ scan, endpoints, dependencies }) =>
        json(detectConcerns(as.scan(scan), as.endpoints(endpoints), as.dependencies(dependencies)))
    }),
    tool({
      name: "draft_test_plan",
      description: "Turn discovery findings into a structured performance test plan: endpoint mix, scenarios, virtual users, durations and thresholds.",
      inputSchema: objectSchema({ scan: ANY_OBJECT, endpoints: ANY_ARRAY, dependencies: ANY_OBJECT, concerns: ANY_OBJECT, targets: ANY_OBJECT }),
      annotations: { title: "Draft test plan", ...READ_ONLY, approval: { mode: "never", reason: "Pure computation over discovery output." } },
      execute: ({ scan, endpoints, dependencies, concerns, targets }) =>
        json(
          buildTestPlan({
            repoName: as.scan(scan).repoName,
            endpoints: as.endpoints(endpoints),
            dependencies: as.dependencies(dependencies),
            concerns: as.concerns(concerns),
            targets: as.targets(targets)
          })
        )
    }),
    tool({
      name: "write_artifacts",
      description: "Write discovery.json, test-plan.json and test-plan.md into this run's folder under runs/.",
      inputSchema: objectSchema({
        runDir: { type: "string" },
        scan: ANY_OBJECT,
        endpoints: ANY_ARRAY,
        dependencies: ANY_OBJECT,
        concerns: ANY_OBJECT,
        plan: ANY_OBJECT,
        scoutBrief: { type: "string" },
        plannerReview: { type: "string" }
      }),
      annotations: {
        title: "Write run artifacts",
        readOnly: false,
        destructive: false,
        idempotent: true,
        risk: "low",
        approval: { mode: "never", reason: "Writes only inside this run's folder under runs/." },
        provenance: { kind: "local", source: "nightops" }
      },
      execute: (input) => {
        const runDir = assertInsideRunsRoot(runsRoot, text(input.runDir, "runDir"));
        return json(
          writeArtifacts({
            runDir,
            scan: as.scan(input.scan),
            endpoints: as.endpoints(input.endpoints),
            dependencies: as.dependencies(input.dependencies),
            concerns: as.concerns(input.concerns),
            plan: as.plan(input.plan),
            scoutBrief: text(input.scoutBrief, "scoutBrief"),
            plannerReview: text(input.plannerReview, "plannerReview")
          })
        );
      }
    })
  ];
}
