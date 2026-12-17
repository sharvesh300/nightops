/**
 * Child process for the crash test: runs a planning run whose `hangAt` tool never returns, so the
 * parent can SIGKILL it mid-step. Usage: node crash-child.ts <dir> <repoPath> <hangAt>
 */
import { join } from "node:path";
import { createTeam, runPlanning } from "../../src/team.ts";
import { countingTools, testConfig } from "./harness.ts";

const [dir, repoPath, hangAt] = process.argv.slice(2);
if (dir === undefined || repoPath === undefined || hangAt === undefined) throw new Error("usage: crash-child.ts <dir> <repoPath> <hangAt>");
const config = testConfig(dir);
const team = createTeam(config, { memory: false, tools: countingTools(config.runsDir, join(dir, "calls.log"), { hangAt }) });
await runPlanning(config, team, { repoPath });
