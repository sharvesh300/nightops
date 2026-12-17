/**
 * Shared shapes passed between the workflow's tool steps. Every value here must stay JSON-serializable:
 * tool results are stored in workflow checkpoints and restored verbatim on resume.
 */

export type Severity = "high" | "medium" | "low";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "ANY";

export interface RepositoryScan {
  readonly repoPath: string;
  readonly repoName: string;
  readonly fileCount: number;
  readonly sourceFileCount: number;
  readonly truncated: boolean;
  readonly languages: Readonly<Record<string, number>>;
  readonly frameworks: readonly string[];
  readonly manifests: readonly string[];
  readonly sourceFiles: readonly string[];
}

export interface Endpoint {
  readonly id: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly framework: string;
  readonly file: string;
  readonly line: number;
}

export type DependencyCategory =
  | "web-framework"
  | "datastore"
  | "orm"
  | "cache"
  | "queue"
  | "http-client"
  | "auth-crypto"
  | "observability"
  | "other";

export interface Dependency {
  readonly name: string;
  readonly version: string;
  readonly ecosystem: string;
  readonly category: DependencyCategory;
  readonly manifest: string;
}

export interface DependencyReport {
  readonly dependencies: readonly Dependency[];
  readonly byCategory: Readonly<Partial<Record<DependencyCategory, readonly string[]>>>;
  readonly hasDatastore: boolean;
  readonly hasCache: boolean;
  readonly hasQueue: boolean;
}

export interface PerformanceConcern {
  readonly id: string;
  readonly rule: string;
  readonly severity: Severity;
  readonly title: string;
  readonly file: string;
  readonly line: number;
  readonly evidence: string;
  readonly rationale: string;
  readonly endpointIds: readonly string[];
}

export interface ConcernReport {
  readonly concerns: readonly PerformanceConcern[];
  readonly countsBySeverity: Readonly<Record<Severity, number>>;
  readonly endpointRisk: Readonly<Record<string, number>>;
}

export interface PlanTargets {
  readonly baseUrl: string;
  readonly targetVus: number;
  readonly maxEndpoints: number;
  readonly readP95Ms: number;
  readonly writeP95Ms: number;
  readonly errorRate: number;
}

export interface Stage {
  readonly durationSeconds: number;
  readonly targetVus: number;
}

export interface Threshold {
  readonly metric: string;
  readonly condition: string;
  readonly scope: string;
}

export interface SelectedEndpoint {
  readonly endpointId: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly weightPercent: number;
  readonly riskScore: number;
  readonly reasons: readonly string[];
}

export interface Scenario {
  readonly name: string;
  readonly purpose: string;
  readonly executor: "constant-vus" | "ramping-vus";
  readonly stages: readonly Stage[];
  readonly peakVus: number;
  readonly totalDurationSeconds: number;
  readonly optional: boolean;
}

export interface TestPlan {
  readonly version: 1;
  readonly repoName: string;
  readonly baseUrl: string;
  readonly endpoints: readonly SelectedEndpoint[];
  readonly scenarios: readonly Scenario[];
  readonly thresholds: readonly Threshold[];
  readonly hypotheses: readonly string[];
  readonly preconditions: readonly string[];
  readonly outOfScope: readonly string[];
}
