import { basename, extname } from "node:path";
import type { RepositoryScan } from "../domain/types.ts";
import { SOURCE_EXTENSIONS, isSourceFile, resolveRepoRoot, walkRepository } from "./fs-walk.ts";
import { isManifest, readDependencies } from "./manifests.ts";

/** Dependency-name fragments that identify a backend web framework. */
const FRAMEWORK_MARKERS: ReadonlyArray<readonly [string, string]> = [
  ["express", "express"],
  ["fastify", "fastify"],
  ["koa", "koa"],
  ["@nestjs/core", "nestjs"],
  ["hono", "hono"],
  ["@hapi/hapi", "hapi"],
  ["fastapi", "fastapi"],
  ["flask", "flask"],
  ["django", "django"],
  ["starlette", "starlette"],
  ["gin-gonic/gin", "gin"],
  ["labstack/echo", "echo"],
  ["go-chi/chi", "chi"],
  ["gofiber/fiber", "fiber"],
  ["spring-boot", "spring"],
  ["rails", "rails"],
  ["sinatra", "sinatra"]
];

export function scanRepository(repoPath: string): RepositoryScan {
  const root = resolveRepoRoot(repoPath);
  const { files, truncated } = walkRepository(root);
  const sourceFiles = files.filter(isSourceFile);
  const languages: Record<string, number> = {};
  for (const file of sourceFiles) {
    const language = SOURCE_EXTENSIONS[extname(file)];
    if (language) languages[language] = (languages[language] ?? 0) + 1;
  }
  const manifests = files.filter(isManifest);
  return {
    repoPath: root,
    repoName: basename(root),
    fileCount: files.length,
    sourceFileCount: sourceFiles.length,
    truncated,
    languages,
    frameworks: detectFrameworks(root, manifests, sourceFiles),
    manifests,
    sourceFiles
  };
}

function detectFrameworks(root: string, manifests: readonly string[], sourceFiles: readonly string[]): string[] {
  const found = new Set<string>();
  for (const dep of readDependencies(root, manifests)) {
    for (const [marker, framework] of FRAMEWORK_MARKERS) {
      if (dep.name === marker || dep.name.endsWith(`/${marker}`) || dep.name.includes(marker + ":")) found.add(framework);
      if (marker === "spring-boot" && dep.name.includes("spring-boot")) found.add(framework);
    }
  }
  // Rails apps keep routes in config/routes.rb; Django projects in urls.py even without a pinned manifest.
  if (sourceFiles.some((file) => file.endsWith("config/routes.rb"))) found.add("rails");
  if (sourceFiles.some((file) => basename(file) === "urls.py")) found.add("django");
  return [...found].sort((a, b) => a.localeCompare(b));
}
