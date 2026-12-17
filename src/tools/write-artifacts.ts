import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConcernReport, DependencyReport, Endpoint, PerformanceConcern, RepositoryScan, Scenario, TestPlan } from "../domain/types.ts";
import { writeJsonAtomic } from "../persistence.ts";

export interface ArtifactInput {
  readonly runDir: string;
  readonly scan: RepositoryScan;
  readonly endpoints: readonly Endpoint[];
  readonly dependencies: DependencyReport;
  readonly concerns: ConcernReport;
  readonly plan: TestPlan;
  readonly scoutBrief: string;
  readonly plannerReview: string;
}

export interface ArtifactResult {
  readonly files: readonly string[];
}

/** Writes the discovery and plan for one run. Overwrites on a re-run, so a resumed step is safe to repeat. */
export function writeArtifacts(input: ArtifactInput): ArtifactResult {
  const discovery = {
    repository: { ...input.scan, sourceFiles: undefined },
    endpoints: input.endpoints,
    dependencies: input.dependencies,
    concerns: input.concerns,
    scoutBrief: input.scoutBrief
  };
  writeJsonAtomic(join(input.runDir, "discovery.json"), discovery);
  writeJsonAtomic(join(input.runDir, "test-plan.json"), { ...input.plan, plannerReview: input.plannerReview });
  writeFileSync(join(input.runDir, "test-plan.md"), renderMarkdown(input));
  return { files: ["discovery.json", "test-plan.json", "test-plan.md"] };
}

function cell(value: string): string {
  return value.replaceAll("|", String.raw`\|`).replaceAll("\n", " ");
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`;
}

function listOrNone(items: readonly string[], separator: string, none: string): string {
  return items.length > 0 ? items.join(separator) : none;
}

function formatStages(scenario: Scenario): string {
  return scenario.stages.map((stage) => formatDuration(stage.durationSeconds) + "→" + stage.targetVus).join(", ");
}

function location(concern: PerformanceConcern): string {
  return concern.line > 0 ? concern.file + ":" + concern.line : concern.file;
}

/** Agent text is shown only when a real model wrote it; the echo model just repeats its prompt. */
function narrative(text: string): string {
  return text.startsWith("Echo:") ? "_Skipped: the run used the keyless `echo` model. Set `OMEGA_MODEL` in `.env` for a written narrative._" : text;
}

export function renderMarkdown(input: ArtifactInput): string {
  const { scan, plan, concerns } = input;
  const lines: string[] = [
    `# Performance test plan: ${scan.repoName}`,
    "",
    `Generated ${new Date().toISOString()} by Nightops (repo-scout → perf-planner). Planning only: no load was sent.`,
    "",
    "## Repository",
    "",
    `- Path: \`${scan.repoPath}\``,
    `- Languages: ${listOrNone(Object.entries(scan.languages).map(([lang, n]) => lang + " (" + n + ")"), ", ", "none detected")}`,
    `- Frameworks: ${scan.frameworks.join(", ") || "none detected"}`,
    `- Endpoints found: ${input.endpoints.length}`,
    `- Dependencies: ${listOrNone(Object.entries(input.dependencies.byCategory).map(([cat, names]) => cat + ": " + (names ?? []).join(", ")), "; ", "none categorized")}`,
    `- Concerns: ${concerns.countsBySeverity.high} high, ${concerns.countsBySeverity.medium} medium, ${concerns.countsBySeverity.low} low`,
    "",
    "## Discovery brief (repo-scout)",
    "",
    narrative(input.scoutBrief),
    "",
    "## Selected endpoints",
    "",
    "| Endpoint | Weight | Risk | Why |",
    "| --- | ---: | ---: | --- |",
    ...plan.endpoints.map((e) => `| \`${cell(e.endpointId)}\` | ${e.weightPercent}% | ${e.riskScore} | ${cell(e.reasons.join("; "))} |`),
    "",
    "## Scenarios",
    "",
    "| Scenario | Peak VUs | Duration | Stages | Optional | Purpose |",
    "| --- | ---: | ---: | --- | --- | --- |",
    ...plan.scenarios.map(
      (s) =>
        `| ${s.name} | ${s.peakVus} | ${formatDuration(s.totalDurationSeconds)} | ${formatStages(s)} | ${s.optional ? "yes" : "no"} | ${cell(s.purpose)} |`
    ),
    "",
    "## Thresholds",
    "",
    "| Metric | Condition | Scope |",
    "| --- | --- | --- |",
    ...plan.thresholds.map((t) => `| ${t.metric} | \`${t.condition}\` | ${cell(t.scope)} |`),
    "",
    "## Hypotheses to verify",
    "",
    ...(plan.hypotheses.length > 0 ? plan.hypotheses.map((h) => `- ${h}`) : ["- No static concerns were found; use the stress scenario to find the first limit."]),
    "",
    "## Concerns",
    "",
    "| Id | Severity | Rule | Location | Evidence |",
    "| --- | --- | --- | --- | --- |",
    ...concerns.concerns.map((c) => `| ${c.id} | ${c.severity} | ${c.rule} | ${cell(location(c))} | \`${cell(c.evidence)}\` |`),
    "",
    "## Preconditions",
    "",
    ...plan.preconditions.map((p) => `- ${p}`),
    "",
    "## Out of scope (this version)",
    "",
    ...plan.outOfScope.map((p) => `- ${p}`),
    "",
    "## Planner review (perf-planner)",
    "",
    narrative(input.plannerReview),
    ""
  ];
  return lines.join("\n");
}
