import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";

/** Directories that never hold first-party backend source. */
const IGNORED_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  "coverage",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".tox",
  ".gradle",
  ".idea",
  ".vscode",
  ".omega",
  "runs"
]);

export const SOURCE_EXTENSIONS: Readonly<Record<string, string>> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".mts": "TypeScript",
  ".cts": "TypeScript",
  ".js": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".go": "Go",
  ".java": "Java",
  ".kt": "Kotlin",
  ".rb": "Ruby",
  ".php": "PHP",
  ".cs": "C#"
};

/** Files larger than this are skipped when reading source: they are generated or vendored far more often than hand-written. */
export const MAX_SOURCE_BYTES = 512 * 1024;
export const MAX_FILES = 5000;

export interface WalkResult {
  readonly files: readonly string[];
  readonly truncated: boolean;
}

/** Lists repository files (paths relative to `root`, POSIX separators), skipping dependency and build folders. */
export function walkRepository(root: string, maxFiles = MAX_FILES): WalkResult {
  const files: string[] = [];
  const pending: string[] = [resolve(root)];
  let truncated = false;
  for (let dir = pending.pop(); dir !== undefined && !truncated; dir = pending.pop()) {
    truncated = !visitDirectory(root, dir, files, pending, maxFiles);
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, truncated };
}

/** Adds a directory's files to `files` and its subdirectories to `pending`; returns false once the file cap is hit. */
function visitDirectory(root: string, dir: string, files: string[], pending: string[], maxFiles: number): boolean {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory() && !IGNORED_DIRS.has(entry.name)) pending.push(full);
    if (!entry.isFile()) continue;
    if (files.length >= maxFiles) return false;
    files.push(toPosix(relative(root, full)));
  }
  return true;
}

export function isSourceFile(file: string): boolean {
  return extname(file) in SOURCE_EXTENSIONS && !isTestFile(file);
}

export function isTestFile(file: string): boolean {
  const name = basename(file);
  return (
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) ||
    /^test_.*\.py$/.test(name) ||
    /_test\.(py|go)$/.test(name) ||
    /(^|\/)(tests?|__tests__|spec)\//.test(file)
  );
}

/** Reads a repository file as UTF-8, or returns undefined when it is missing, unreadable or too large. */
export function readRepoFile(root: string, file: string): string | undefined {
  const full = resolve(root, file);
  // Never follow a path that escapes the repository root.
  if (!full.startsWith(resolve(root) + sep) && full !== resolve(root)) return undefined;
  try {
    if (statSync(full).size > MAX_SOURCE_BYTES) return undefined;
    return readFileSync(full, "utf8");
  } catch {
    return undefined;
  }
}

export function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/** Validates that a directory exists and returns its absolute path. */
export function resolveRepoRoot(repoPath: string): string {
  const root = resolve(repoPath);
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`Repository path is not a directory: ${repoPath}`);
  return root;
}
