# Nightops

An Omega agent team for **automated backend performance testing, bottleneck diagnosis and evidence-based optimization**.

This first version covers **repository discovery** and **performance test planning** only. It sends no load, connects to no monitoring, changes no code and deploys nothing.

| Agent | Spec | Job |
| --- | --- | --- |
| **Repo Scout** | [`agents/repo-scout.agent.json`](agents/repo-scout.agent.json) | Inspects a backend repository (endpoints, dependencies, likely performance concerns) and writes a discovery brief. |
| **Perf Planner** | [`agents/perf-planner.agent.json`](agents/perf-planner.agent.json) | Turns the scout's findings into a structured test plan (endpoint selection, virtual users, durations, thresholds) and reviews it. |

Built on `@future-agi/omega-core`, `@future-agi/omega-sdk` and `@future-agi/omega-memory` (npm). It follows the patterns in [cookbook 39 (crash-safe workflow)](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow) and [cookbook 41 (nightly scheduled agent)](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent).

## Setup

Requirements: Node.js 24 or newer (it runs the TypeScript sources directly) and npm. The `omega` CLI is needed only for the Omega proof commands.

```bash
npm install
cp .env.example .env        # optional: every setting has a default
npm test                    # 46 keyless tests, about 20 s
```

Plan a repository:

```bash
npm start -- --repo ../path/to/your-backend
```

```text
model: echo (keyless)
started run 20261217T071907Z_your-backend: succeeded (attempt 1)
  log:  runs/20261217T071907Z_your-backend/steps.log
  plan: runs/20261217T071907Z_your-backend/test-plan.md
```

By default the team runs **keyless** on Omega's `echo` model. All the analysis and the full test plan are deterministic, so they are produced without a model. With the keyless model, only the two agents' written narratives (the discovery brief and the planner's review) are skipped. To get them, set a model in `.env`. Any OpenAI-compatible Chat Completions endpoint works:

```bash
OMEGA_MODEL=gpt-4o-mini
OMEGA_MODEL_BASE_URL=https://api.openai.com/v1
OMEGA_MODEL_API_KEY=...
```

The other settings in [`.env.example`](.env.example) set the plan's targets: target VUs, read/write p95 thresholds, error rate, endpoint count and the test environment's base URL.

## How it works

```
input ─► scan_repository ─► map_endpoints ─► analyze_dependencies ─► detect_concerns ─► repo_scout (agent)
                                                                                              │
          final ◄─ write_artifacts ◄─ perf_planner (agent) ◄─ draft_test_plan ◄────────────────┘
```

The team is one Omega workflow ([`src/workflow.ts`](src/workflow.ts)) run by `AgentWorkflowRunner`. Each step runs in its own superstep.

- **Repo Scout's tool steps** are read-only and deterministic ([`src/tools/`](src/tools)):
  - `scan_repository` inventories languages, frameworks and manifests. It skips `node_modules`, build output and tests.
  - `map_endpoints` finds routes for Express/Fastify/Koa (including `app.use("/prefix", router)` mounts), NestJS, FastAPI, Flask, Django, Spring, Go (gin/echo/chi/fiber/net/http) and Rails.
  - `analyze_dependencies` classifies datastores, ORMs, caches, queues, HTTP clients, auth and observability libraries. It reads npm, pip/pyproject, Go, Maven/Gradle and Bundler manifests.
  - `detect_concerns` flags likely N+1 access, blocking I/O, unbounded queries, outbound calls without timeouts, large body limits and missing caches. Each concern has an id, a `file:line` and the matched line. Long string literals and credentials in URLs are masked.
- **The `repo_scout` agent** writes the discovery brief from that evidence.
- **`draft_test_plan`** ([`src/tools/build-test-plan.ts`](src/tools/build-test-plan.ts)) produces the plan:
  - **Endpoints**: ranked by risk, with health, metrics and docs routes excluded. The traffic mix is 70% reads and 30% writes, weighted by risk.
  - **Scenarios**: smoke, load, stress, and optional spike and soak. Soak is included only when there is a datastore, cache or queue. Each scenario has VU stages and durations.
  - **Thresholds**: error rate, checks, and p95/p99 per read/write class, plus per-endpoint p95 for endpoints with high-severity concerns.
  - **Also listed**: hypotheses tied to concern ids, preconditions, and what is out of scope.
- **The `perf_planner` agent** reviews the draft against the scout's brief. Any change it recommends is stated explicitly, with old and new values.
- **`write_artifacts`** writes `discovery.json`, `test-plan.json` and `test-plan.md` into the run's folder. It refuses any path outside `runs/`.

Both agents are given **no tools** (`tools: []`). The runtime refuses any tool call they attempt, so neither agent can re-run a step on its own. Their memory is an encrypted `FileMemoryStore` from `@future-agi/omega-memory` at `.omega/memory/`, with its key file beside it. Learning is `supervised`, and the `no-secrets` guardrail blocks credentials in agent output.

## Progress on disk and resume

Every run gets its own folder:

```
runs/20261217T071907Z_your-backend/
  run.json            status, attempts, workflow run ids (and the night, for scheduled runs)
  steps.log           timestamped line per step: started / finished / failed / retrying / checkpointed
  events.jsonl        the same events, structured
  checkpoint.json     the latest checkpoint (the resume point)
  checkpoints.jsonl   every checkpoint taken
  discovery.json  test-plan.json  test-plan.md
```

Progress is saved the way cookbook 39 does it:

- The runner awaits the event handler, so each checkpoint is on disk before the next step starts.
- Each checkpoint is written to a temporary file and then renamed, so a kill during a write leaves the previous one intact.
- If a checkpoint can't be saved, the run fails at that point instead of continuing unsaved.

**Restarting picks up where the run stopped.** `npm start -- --repo <same repo>` finds the newest unfinished run for that repository and calls `runner.resume` from its checkpoint. Steps that finished are restored from the checkpoint and do not run again. The step that was in flight when the process died runs again, which is safe because every tool is read-only or idempotent. A failed run resumes the same way and re-runs only the failed step. Pass `--new` to start over instead.

`test/crash-resume.test.ts` proves this. It SIGKILLs a child process in the middle of `draft_test_plan`, resumes in another process, and asserts:
- the four discovery steps ran exactly once;
- only the step that was in flight ran twice;
- the same run folder is continued.

A lock file (`runs/.lock`) keeps two processes from resuming the same run. A lock left behind by a dead process is taken over.

## Nightly schedule

Following cookbook 41, the schedule file is the cron job's memory:

```bash
npm run schedule:init -- --repo ../path/to/your-backend    # lastRunAt = latest 02:00 UTC passed (--hour to change)
npm run tick                                               # what cron runs
npm run status                                             # list runs
```

- **One run per night.** A night's id is its due time (`nightly-20261218T020000Z`), not the time cron fired. Repeated or late firings name the same night, so they resume that night's run instead of starting another.
- **`lastRunAt` only moves on success.** A failed or killed night is resumed by the next tick. After 3 attempts the tick stops retrying that night and exits 2.
- **Missed nights catch up one per tick**, oldest first.
- Tick decisions are logged to `runs/schedule.log`.

Tick every 15 minutes so a missed 02:00 firing is picked up:

```text
*/15 * * * * cd /path/to/nightops && npm run tick >> runs/cron.log 2>&1
```

The tick runs the team in-process rather than through `omega durable-task` and `omega worker`. Cookbook 41 notes that the CLI worker cannot run custom tool code; it would run these tools as stubs.

## Checks

```bash
npm run check          # typecheck + ESLint (incl. eslint-plugin-sonarjs) + tests with coverage + Omega artifact sync + scaffold guard
```

**SonarQube.** `sonar-project.properties` configures the scan: sources, tests, the lcov report from `npm run coverage`, and the fixture repositories (intentionally bad code) excluded. ESLint runs the `sonarjs` rules, so most Sonar findings appear in `npm run lint` first. To scan against a server:

```bash
npm run coverage
SONAR_HOST_URL=http://host.docker.internal:9000 SONAR_TOKEN=... npm run sonar
```

**Omega proof gates** (see `AGENTS.md`):

```bash
npm run omega:sync      # regenerate omega.workflow.json + omega.capabilities.json from the code
npm run validate        # omega validate: lead spec and both agent specs
npm run workflow:validate
npm run eval            # omega eval on omega.eval.json
npm run simulate        # omega simulate on omega.simulation.json
npm run workflow        # the workflow through the omega CLI (declared tools run as stubs there)
npm run framework       # omega framework check
omega first-run status --json
```

`omega.agent.json` is the team's portable lead spec. `omega.workflow.json` and `omega.capabilities.json` are generated from the code by `npm run omega:sync`, and `npm run check` fails if they are stale. The framework bundle in `.omega/framework/nightops/` was regenerated with `omega framework bundle` and includes all three specs.

## Layout

```
agents/                    portable specs for Repo Scout and Perf Planner (source of truth)
src/cli.ts                 commands: plan (npm start), tick, schedule-init, status
src/workflow.ts            the team workflow graph
src/team.ts                runtime, memory, start-or-resume
src/persistence.ts         run folders, atomic checkpoints, steps.log / events.jsonl
src/schedule.ts            nightly schedule (cookbook 41)
src/tools/                 the six tools and their analyzers
test/                      node:test suites; test/fixtures holds two sample backends
scripts/sync-omega.ts      generates omega.workflow.json + omega.capabilities.json
```

## Limits

- Discovery is static and line-based. Concerns are leads to verify under load, not proof of a bottleneck. Expect some false positives and misses, especially routes built dynamically or mounted through several layers of routers.
- Very large repositories: the scan reads at most 5,000 files, skips files over 512 KB, and passes endpoints and concerns to the model in full.
- Checkpoints and `discovery.json` contain repository paths and code excerpts as plain text. Treat `runs/` like source code.
- Changing the workflow graph (adding, removing or renaming a step) prevents resuming runs started before the change. Finish them or start over with `--new`. Switching models does not: both agents always use the provider id `nightops-model`.
