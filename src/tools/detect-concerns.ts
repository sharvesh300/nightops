import type { ConcernReport, DependencyReport, Endpoint, PerformanceConcern, RepositoryScan, Severity } from "../domain/types.ts";
import { readRepoFile } from "./fs-walk.ts";

/**
 * Static, line-based heuristics. They point a performance tester at code worth loading; they do not
 * prove a bottleneck. Every concern carries the line it matched so a reviewer can confirm or dismiss it.
 */
interface LineRule {
  readonly rule: string;
  readonly severity: Severity;
  readonly title: string;
  readonly rationale: string;
  readonly pattern: RegExp;
  /** The rule is suppressed on lines that also match this. */
  readonly unless?: RegExp;
}

const DB_CALL = /\.(find|findOne|findMany|findAll|findById|findUnique|query|execute|get|filter|select|aggregate|count)\(|\.objects\./;
const LOOP_START = /\b(?:for|while)\s*\(|\bfor\s+[\w,() ]{1,80}\bin\b|\.(?:forEach|map)\(/;
const LOOP_WINDOW = 4;

const LINE_RULES: readonly LineRule[] = [
  {
    rule: "blocking-io",
    severity: "high",
    title: "Synchronous I/O or CPU-bound call on the request path",
    rationale: "Synchronous file, process or hashing calls block the event loop/worker, so latency grows with every concurrent request.",
    pattern: /\b(readFileSync|writeFileSync|execSync|spawnSync|pbkdf2Sync|scryptSync|hashSync|compareSync)\(/
  },
  {
    rule: "blocking-sleep",
    severity: "medium",
    title: "Sleep inside server code",
    rationale: "A blocking sleep holds a worker for its whole duration and caps throughput under load.",
    pattern: /\btime\.sleep\(|\bThread\.sleep\(/
  },
  {
    rule: "unbounded-query",
    severity: "medium",
    title: "Query without an explicit limit",
    rationale: "Result sets that grow with the data make response time and memory grow with it; list endpoints need pagination.",
    pattern: /\.(findAll|findMany)\(\s*\)|\.find\(\s*(?:\{\s*\}\s*)?\)|\)\.all\(\)|\.objects\.all\(\)|SELECT \* FROM/i,
    unless: /\b(limit|take|top|first|paginate)\b/i
  },
  {
    rule: "outbound-http-no-timeout",
    severity: "medium",
    title: "Outbound HTTP call without a timeout",
    rationale: "A slow downstream holds the request (and its connection) open; under load this exhausts workers and pools.",
    pattern: /\b(axios\.(get|post|put|patch|delete)|requests\.(get|post|put|patch|delete)|httpx\.(get|post)|httpx\.(?:Async)?Client\(|got\(|fetch\()/,
    unless: /timeout|signal/i
  },
  {
    rule: "large-body-limit",
    severity: "low",
    title: "Large request body limit",
    rationale: "Accepting very large bodies lets a few requests consume most memory and parse time.",
    pattern: /limit\s*:\s*['"]\d{2,}\s*mb['"]/i
  },
  {
    rule: "regex-per-request",
    severity: "low",
    title: "Regular expression compiled on the request path",
    rationale: "Building a RegExp per request costs CPU that a module-level constant avoids.",
    pattern: /new RegExp\(|re\.compile\(/
  }
];

const SEVERITY_WEIGHT: Readonly<Record<Severity, number>> = { high: 5, medium: 3, low: 1 };

export function detectConcerns(
  scan: Pick<RepositoryScan, "repoPath" | "sourceFiles">,
  endpoints: readonly Endpoint[],
  dependencies: Pick<DependencyReport, "hasCache" | "hasDatastore">
): ConcernReport {
  const concerns: PerformanceConcern[] = [];
  const endpointsByFile = groupByFile(endpoints);
  for (const file of scan.sourceFiles) {
    const content = readRepoFile(scan.repoPath, file);
    if (content === undefined) continue;
    const fileEndpoints = endpointsByFile.get(file) ?? [];
    concerns.push(...scanLines(file, content, fileEndpoints));
  }
  concerns.push(...structuralConcerns(endpoints, dependencies));
  const numbered = concerns.map((concern, index) => ({ ...concern, id: `C${String(index + 1).padStart(3, "0")}` }));
  return { concerns: numbered, countsBySeverity: countSeverities(numbered), endpointRisk: endpointRisk(endpoints, numbered) };
}

function scanLines(file: string, content: string, fileEndpoints: readonly Endpoint[]): PerformanceConcern[] {
  const found: PerformanceConcern[] = [];
  const lines = content.split("\n");
  let lastLoopLine = -LOOP_WINDOW - 1;
  lines.forEach((text, index) => {
    const line = index + 1;
    if (isComment(text)) return;
    if (LOOP_START.test(text)) lastLoopLine = line;
    for (const rule of LINE_RULES) {
      if (rule.pattern.test(text) && !(rule.unless?.test(text) ?? false)) {
        found.push(concern(rule.rule, rule.severity, rule.title, rule.rationale, file, line, text, nearestEndpoints(fileEndpoints, line)));
      }
    }
    const inLoop = line - lastLoopLine <= LOOP_WINDOW && line !== lastLoopLine;
    if (inLoop && /\bawait\b/.test(text) && DB_CALL.test(text)) {
      found.push(
        concern(
          "n-plus-one",
          "high",
          "Possible N+1 query: awaited data access inside a loop",
          "One round-trip per item makes latency proportional to the collection size; batch or join instead.",
          file,
          line,
          text,
          nearestEndpoints(fileEndpoints, line)
        )
      );
    }
  });
  return found;
}

function structuralConcerns(endpoints: readonly Endpoint[], dependencies: Pick<DependencyReport, "hasCache" | "hasDatastore">): PerformanceConcern[] {
  const found: PerformanceConcern[] = [];
  const reads = endpoints.filter((endpoint) => endpoint.method === "GET" || endpoint.method === "ANY");
  if (dependencies.hasDatastore && !dependencies.hasCache && reads.length > 0) {
    found.push(
      concern(
        "no-cache-layer",
        "low",
        "Read endpoints backed by a datastore with no cache dependency",
        "Every read goes to the database; repeated hot reads under load will show up as datastore latency and connection-pool pressure.",
        "(dependencies)",
        0,
        `${reads.length} read endpoint(s), datastore present, no cache library found`,
        reads.map((endpoint) => endpoint.id)
      )
    );
  }
  return found;
}

function concern(
  rule: string,
  severity: Severity,
  title: string,
  rationale: string,
  file: string,
  line: number,
  evidence: string,
  endpointIds: readonly string[]
): PerformanceConcern {
  return { id: "", rule, severity, title, rationale, file, line, evidence: redact(evidence.trim()).slice(0, 200), endpointIds };
}

/** Long string literals in evidence may be keys or connection strings; they are masked before any agent or file sees them. */
export function redact(text: string): string {
  return text.replaceAll(/(["'`])[^"'`\s]{16,}\1/g, "$1***$1").replaceAll(/\b\w+:\/\/[^\s"'`]*@[^\s"'`]+/g, "***");
}

function isComment(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*") || trimmed.startsWith("/*");
}

/** Attributes a line to the route declared closest above it in the same file (handlers usually follow their route). */
function nearestEndpoints(fileEndpoints: readonly Endpoint[], line: number): string[] {
  const above = fileEndpoints.filter((endpoint) => endpoint.line <= line);
  if (above.length === 0) return fileEndpoints.length === 1 ? [fileEndpoints[0]!.id] : [];
  const closest = Math.max(...above.map((endpoint) => endpoint.line));
  return above.filter((endpoint) => endpoint.line === closest).map((endpoint) => endpoint.id);
}

function groupByFile(endpoints: readonly Endpoint[]): Map<string, Endpoint[]> {
  const byFile = new Map<string, Endpoint[]>();
  for (const endpoint of endpoints) {
    const list = byFile.get(endpoint.file) ?? [];
    list.push(endpoint);
    byFile.set(endpoint.file, list);
  }
  return byFile;
}

function countSeverities(concerns: readonly PerformanceConcern[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { high: 0, medium: 0, low: 0 };
  for (const item of concerns) counts[item.severity]++;
  return counts;
}

function endpointRisk(endpoints: readonly Endpoint[], concerns: readonly PerformanceConcern[]): Record<string, number> {
  const risk: Record<string, number> = {};
  for (const endpoint of endpoints) risk[endpoint.id] = 0;
  for (const item of concerns) {
    for (const id of item.endpointIds) risk[id] = (risk[id] ?? 0) + SEVERITY_WEIGHT[item.severity];
  }
  return risk;
}
