import { agentStep, defineWorkflow, inputStep, outputStep, toolStep, type AgentSpec, type AgentWorkflow } from "@future-agi/omega-core";

export const WORKFLOW_ID = "nightops-perf-discovery";

/** Model calls can fail transiently; deterministic tool steps are not retried. */
const AGENT_RETRY = { maxAttempts: 3, backoffMs: 2000 } as const;

const SCOUT_PROMPT = [
  "Write the discovery brief for repository {{nodes.scan_repository.content.repoName}}.",
  "Frameworks: {{nodes.scan_repository.content.frameworks}}",
  "Languages (source files per language): {{nodes.scan_repository.content.languages}}",
  "Source files scanned: {{nodes.scan_repository.content.sourceFileCount}} (listing truncated: {{nodes.scan_repository.content.truncated}})",
  "Endpoints: {{nodes.map_endpoints.content}}",
  "Dependencies by category: {{nodes.analyze_dependencies.content.byCategory}}",
  "Concerns: {{nodes.detect_concerns.content.concerns}}",
  "Endpoint risk scores: {{nodes.detect_concerns.content.endpointRisk}}"
].join("\n");

const PLANNER_PROMPT = [
  "Review the draft performance test plan for repository {{nodes.scan_repository.content.repoName}}.",
  "Repo Scout's discovery brief:",
  "{{nodes.repo_scout.content}}",
  "Draft plan:",
  "{{nodes.draft_test_plan.content}}"
].join("\n");

/**
 * The team's workflow. One step per superstep, so a checkpoint lands on disk after each one and a
 * restarted process resumes at the step that had not finished.
 *
 *   repo-scout:   scan_repository → map_endpoints → analyze_dependencies → detect_concerns → repo_scout (brief)
 *   perf-planner: draft_test_plan → perf_planner (review) → write_artifacts
 */
export function teamWorkflow(scout: AgentSpec, planner: AgentSpec, options: { inline?: boolean } = {}): AgentWorkflow {
  // `inline` embeds the agent specs in the graph (for the portable omega.workflow.json); at runtime the
  // runner is given the agents instead.
  const inline = options.inline ?? false;
  return defineWorkflow({
    id: WORKFLOW_ID,
    name: "Nightops performance discovery and test planning",
    description: "Repo Scout inspects a backend repository; Perf Planner turns its findings into a structured performance test plan.",
    steps: [
      inputStep(),
      toolStep("scan_repository", "scan_repository", { arguments: { repoPath: "{{input.repoPath}}" } }),
      toolStep("map_endpoints", "map_endpoints", { arguments: { scan: "{{nodes.scan_repository.content}}" } }),
      toolStep("analyze_dependencies", "analyze_dependencies", { arguments: { scan: "{{nodes.scan_repository.content}}" } }),
      toolStep("detect_concerns", "detect_concerns", {
        arguments: {
          scan: "{{nodes.scan_repository.content}}",
          endpoints: "{{nodes.map_endpoints.content}}",
          dependencies: "{{nodes.analyze_dependencies.content}}"
        }
      }),
      agentStep("repo_scout", scout, { input: SCOUT_PROMPT, retry: AGENT_RETRY, inline }),
      toolStep("draft_test_plan", "draft_test_plan", {
        arguments: {
          scan: "{{nodes.scan_repository.content}}",
          endpoints: "{{nodes.map_endpoints.content}}",
          dependencies: "{{nodes.analyze_dependencies.content}}",
          concerns: "{{nodes.detect_concerns.content}}",
          targets: "{{input.targets}}"
        }
      }),
      agentStep("perf_planner", planner, { input: PLANNER_PROMPT, retry: AGENT_RETRY, inline }),
      toolStep("write_artifacts", "write_artifacts", {
        arguments: {
          runDir: "{{input.runDir}}",
          scan: "{{nodes.scan_repository.content}}",
          endpoints: "{{nodes.map_endpoints.content}}",
          dependencies: "{{nodes.analyze_dependencies.content}}",
          concerns: "{{nodes.detect_concerns.content}}",
          plan: "{{nodes.draft_test_plan.content}}",
          scoutBrief: "{{nodes.repo_scout.content}}",
          plannerReview: "{{nodes.perf_planner.content}}"
        }
      }),
      outputStep("final", { inputFrom: "nodes.write_artifacts.content" })
    ]
  }).workflow;
}
