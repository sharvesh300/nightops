import { basename } from "node:path";
import { readRepoFile } from "./fs-walk.ts";

export interface RawDependency {
  readonly name: string;
  readonly version: string;
  readonly ecosystem: string;
  readonly manifest: string;
}

type ManifestParser = (content: string) => ReadonlyArray<Omit<RawDependency, "manifest">>;

const MANIFEST_PARSERS: Readonly<Record<string, ManifestParser>> = {
  "package.json": parsePackageJson,
  "requirements.txt": parseRequirements,
  "pyproject.toml": parsePyproject,
  "Pipfile": parsePyproject,
  "go.mod": parseGoMod,
  "pom.xml": parsePom,
  "build.gradle": parseGradle,
  "build.gradle.kts": parseGradle,
  "Gemfile": parseGemfile
};

export function isManifest(file: string): boolean {
  return basename(file) in MANIFEST_PARSERS;
}

/** Parses every dependency manifest in `files`. Unparseable manifests are skipped, not fatal. */
export function readDependencies(root: string, files: readonly string[]): RawDependency[] {
  const result: RawDependency[] = [];
  for (const file of files.filter(isManifest)) {
    const content = readRepoFile(root, file);
    const parser = MANIFEST_PARSERS[basename(file)];
    if (content === undefined || parser === undefined) continue;
    for (const dep of parser(content)) result.push({ ...dep, manifest: file });
  }
  return result;
}

function parsePackageJson(content: string): Parsed[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const record = parsed as Record<string, unknown>;
  const deps = { ...asStringMap(record.dependencies), ...asStringMap(record.optionalDependencies) };
  return Object.entries(deps).map(([name, version]) => ({ name, version, ecosystem: "npm" }));
}

function asStringMap(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

type Parsed = Omit<RawDependency, "manifest">;

const NAME_CHARS = /^[A-Za-z0-9_.-]+/;

/** `uvicorn[standard]>=0.29` → name `uvicorn`, version `>=0.29`. */
function requirementSpec(spec: string): Parsed | undefined {
  const name = NAME_CHARS.exec(spec)?.[0];
  if (name === undefined) return undefined;
  let rest = spec.slice(name.length);
  if (rest.startsWith("[")) rest = rest.slice(rest.indexOf("]") + 1);
  return { name: name.toLowerCase(), version: rest.trim() || "*", ecosystem: "pypi" };
}

function lines(content: string): string[] {
  return content.split("\n").map((line) => line.trim());
}

function parseRequirements(content: string): Parsed[] {
  return lines(content)
    .map((line) => (line.split("#")[0] ?? "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("-"))
    .map(requirementSpec)
    .filter((dep) => dep !== undefined);
}

/** Reads dependency names from pyproject.toml / Pipfile without a TOML parser: quoted requirement strings and `name = "..."` keys. */
function parsePyproject(content: string): Parsed[] {
  const deps = new Map<string, string>();
  let inDependencyTable = false;
  for (const line of lines(content)) {
    if (line.startsWith("[") && !line.startsWith("[\"")) {
      const table = line.slice(1, line.indexOf("]"));
      inDependencyTable = /dependencies|packages/.test(table) && !table.includes("dev");
      continue;
    }
    if (line.startsWith("\"")) {
      const dep = requirementSpec(line.slice(1, line.indexOf("\"", 1)));
      if (dep) deps.set(dep.name, dep.version);
      continue;
    }
    const eq = line.indexOf("=");
    if (!inDependencyTable || eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (NAME_CHARS.exec(name)?.[0] === name && name !== "python") deps.set(name.toLowerCase(), value.replaceAll("\"", "") || "*");
  }
  return [...deps].map(([name, version]) => ({ name, version, ecosystem: "pypi" }));
}

function parseGoMod(content: string): Parsed[] {
  const deps: Parsed[] = [];
  for (const line of lines(content)) {
    const [name, version] = line.replace(/^require\s/, "").trim().split(/\s+/);
    if (name?.includes("/") && name.split("/")[0]?.includes(".") && version?.startsWith("v")) deps.push({ name, version, ecosystem: "go" });
  }
  return deps;
}

function parsePom(content: string): Parsed[] {
  const deps: Parsed[] = [];
  for (const block of content.split("<dependency>").slice(1)) {
    const artifact = /<artifactId>([^<]+)<\/artifactId>/.exec(block)?.[1];
    const group = /<groupId>([^<]+)<\/groupId>/.exec(block)?.[1];
    const version = /<version>([^<]+)<\/version>/.exec(block)?.[1] ?? "*";
    if (artifact) deps.push({ name: group ? `${group}:${artifact}` : artifact, version, ecosystem: "maven" });
  }
  return deps;
}

const GRADLE_DEPENDENCY = /\b(?:implementation|api|runtimeOnly)\b[\s(]*["']([^"']+)["']/;

function parseGradle(content: string): Parsed[] {
  const deps: Parsed[] = [];
  for (const line of lines(content)) {
    const [group, artifact, version] = (GRADLE_DEPENDENCY.exec(line)?.[1] ?? "").split(":");
    if (group && artifact) deps.push({ name: `${group}:${artifact}`, version: version || "*", ecosystem: "maven" });
  }
  return deps;
}

const QUOTED = /["']([^"']+)["']/g;

function parseGemfile(content: string): Parsed[] {
  const deps: Parsed[] = [];
  for (const line of lines(content).filter((l) => l.startsWith("gem "))) {
    const [name, version] = [...line.matchAll(QUOTED)].map((match) => match[1]);
    if (name !== undefined) deps.push({ name, version: version ?? "*", ecosystem: "rubygems" });
  }
  return deps;
}
