import { dirname, extname, posix } from "node:path";
import type { Endpoint, HttpMethod, RepositoryScan } from "../domain/types.ts";
import { readRepoFile } from "./fs-walk.ts";

interface RawRoute {
  readonly method: HttpMethod;
  readonly path: string;
  readonly framework: string;
  readonly line: number;
  /** Variable the route was registered on, used to apply `app.use("/prefix", router)` mounts. */
  readonly receiver?: string;
}

type Extractor = (content: string) => RawRoute[];

/** Receivers that make HTTP calls rather than declare routes (`axios.get("/x")`). */
const CLIENT_RECEIVERS = new Set([
  "axios", "http", "https", "request", "client", "superagent", "got", "ky", "fetch", "req", "res",
  "map", "cache", "redis", "headers", "params", "query", "searchParams", "config", "process", "store", "session"
]);

const JS_ROUTE = /\b(\w{1,64})\.(get|post|put|patch|delete|all)\(\s*(['"`])(\/[^'"`]*)\3/g;
const JS_MOUNT = /\b\w+\.use\(\s*['"`](\/[^'"`]*)['"`]\s*,\s*(\w+)/g;
const JS_IMPORT = /^[ \t]*import\s+(\w+)\s+from\s+['"](\.[^'"]+)['"]/gm;
const JS_REQUIRE = /\b(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
const NEST_CONTROLLER = /@Controller\(\s*['"]([^'"]*)['"]/;
const NEST_ROUTE = /@(Get|Post|Put|Patch|Delete|All)\(\s*(?:['"]([^'"]*)['"]\s*)?\)/;
const PY_METHOD_DECORATOR = /^\s*@(\w+)\.(get|post|put|patch|delete)\(\s*['"]([^'"]*)['"]/;
const PY_ROUTE_DECORATOR = /^\s*@(\w+)\.route\(\s*['"]([^'"]*)['"]([^\n]*)/;
const PY_ROUTER_PREFIX = /^\s*(\w+)\s*=\s*(?:APIRouter|Blueprint)\(([^\n]*)/;
const PY_PREFIX_ARG = /(?:url_)?prefix\s*=\s*['"]([^'"]*)['"]/;
const DJANGO_PATH = /\b(?:re_)?path\(\s*r?['"]([^'"]*)['"]/;
const SPRING_CLASS_MAPPING = /@RequestMapping\(\s*(?:(?:value|path)\s*=\s*)?['"]([^'"]*)['"]/;
const SPRING_METHOD = /@(Get|Post|Put|Patch|Delete|Request)Mapping\b(.*)/;
const FIRST_STRING = /["']([^"']*)["']/;
const GO_ROUTE = /\.(get|post|put|patch|delete)\(\s*"(\/[^"]*)"/i;
const GO_HANDLE = /\bHandle(?:Func)?\(\s*"((?:[A-Z]+ )?\/[^"]*)"/;
const RAILS_ROUTE = /^\s*(get|post|put|patch|delete)\s+['"]([^'"]+)['"]/;
const RAILS_RESOURCES = /^\s*resources?\s+:(\w+)/;

const EXTRACTORS_BY_EXTENSION: Readonly<Record<string, readonly Extractor[]>> = {
  ".ts": [extractJsRoutes, extractNestRoutes],
  ".mts": [extractJsRoutes],
  ".cts": [extractJsRoutes],
  ".js": [extractJsRoutes],
  ".mjs": [extractJsRoutes],
  ".cjs": [extractJsRoutes],
  ".py": [extractPythonDecoratorRoutes, extractDjangoRoutes],
  ".java": [extractSpringRoutes],
  ".kt": [extractSpringRoutes],
  ".go": [extractGoRoutes],
  ".rb": [extractRailsRoutes]
};

export function mapEndpoints(scan: Pick<RepositoryScan, "repoPath" | "sourceFiles">): Endpoint[] {
  const contents = new Map<string, string>();
  for (const file of scan.sourceFiles) {
    const content = readRepoFile(scan.repoPath, file);
    if (content !== undefined) contents.set(file, content);
  }
  const prefixes = resolveMountPrefixes(contents);
  const endpoints = new Map<string, Endpoint>();
  for (const [file, content] of contents) {
    for (const endpoint of endpointsInFile(file, content, prefixes.get(file))) {
      if (!endpoints.has(endpoint.id)) endpoints.set(endpoint.id, endpoint);
    }
  }
  return [...endpoints.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

function endpointsInFile(file: string, content: string, mounts: ReadonlyMap<string, string> | undefined): Endpoint[] {
  const routes = (EXTRACTORS_BY_EXTENSION[extname(file)] ?? []).flatMap((extract) => extract(content));
  return routes.map((route) => {
    const prefix = route.receiver === undefined ? "" : (mounts?.get(route.receiver) ?? mounts?.get("*") ?? "");
    const path = normalizePath(prefix + "/" + route.path);
    return { id: `${route.method} ${path}`, method: route.method, path, framework: route.framework, file, line: route.line };
  });
}

export function normalizePath(path: string): string {
  const collapsed = ("/" + path).replaceAll(/\/+/g, "/");
  return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

function toMethod(value: string): HttpMethod {
  const upper = value.toUpperCase();
  if (upper === "GET" || upper === "POST" || upper === "PUT" || upper === "PATCH" || upper === "DELETE") return upper;
  return "ANY";
}

function lineAt(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) if (content.codePointAt(i) === 10) line++;
  return line;
}

function forEachLine(content: string, visit: (line: string, lineNumber: number) => void): void {
  content.split("\n").forEach((line, index) => {
    visit(line, index + 1);
  });
}

function extractJsRoutes(content: string): RawRoute[] {
  const routes: RawRoute[] = [];
  for (const match of content.matchAll(JS_ROUTE)) {
    const receiver = match[1]!;
    if (CLIENT_RECEIVERS.has(receiver)) continue;
    routes.push({ method: toMethod(match[2]!), path: match[4]!, framework: "node-http", line: lineAt(content, match.index), receiver });
  }
  return routes;
}

function extractNestRoutes(content: string): RawRoute[] {
  const controller = NEST_CONTROLLER.exec(content);
  if (!controller) return [];
  const routes: RawRoute[] = [];
  forEachLine(content, (line, lineNumber) => {
    const match = NEST_ROUTE.exec(line);
    if (match) routes.push({ method: toMethod(match[1]!), path: `${controller[1]}/${match[2] ?? ""}`, framework: "nestjs", line: lineNumber });
  });
  return routes;
}

function extractPythonDecoratorRoutes(content: string): RawRoute[] {
  const routerPrefixes = new Map<string, string>();
  const routes: RawRoute[] = [];
  forEachLine(content, (line, lineNumber) => {
    const router = PY_ROUTER_PREFIX.exec(line);
    if (router) routerPrefixes.set(router[1]!, PY_PREFIX_ARG.exec(router[2]!)?.[1] ?? "");
    const decorated = PY_METHOD_DECORATOR.exec(line);
    if (decorated) {
      const prefix = routerPrefixes.get(decorated[1]!) ?? "";
      routes.push({ method: toMethod(decorated[2]!), path: `${prefix}/${decorated[3]}`, framework: "python", line: lineNumber });
    }
    const routed = PY_ROUTE_DECORATOR.exec(line);
    if (routed) {
      const prefix = routerPrefixes.get(routed[1]!) ?? "";
      for (const method of flaskMethods(routed[3]!)) {
        routes.push({ method, path: `${prefix}/${routed[2]}`, framework: "flask", line: lineNumber });
      }
    }
  });
  return routes;
}

function flaskMethods(args: string): HttpMethod[] {
  const list = /methods\s*=\s*[[(]([^\])]*)/.exec(args)?.[1];
  if (!list) return ["GET"];
  const methods = [...list.matchAll(/['"](\w+)['"]/g)].map((m) => toMethod(m[1]!));
  return methods.length > 0 ? methods : ["GET"];
}

function extractDjangoRoutes(content: string): RawRoute[] {
  if (!content.includes("urlpatterns")) return [];
  const routes: RawRoute[] = [];
  forEachLine(content, (line, lineNumber) => {
    const match = DJANGO_PATH.exec(line);
    if (match) routes.push({ method: "ANY", path: match[1]!.replaceAll(/[\^$]/g, ""), framework: "django", line: lineNumber });
  });
  return routes;
}

function extractSpringRoutes(content: string): RawRoute[] {
  const classIndex = content.search(/\bclass\s+\w+/);
  const header = classIndex === -1 ? "" : content.slice(0, classIndex);
  const prefix = SPRING_CLASS_MAPPING.exec(header)?.[1] ?? "";
  const headerLines = header.split("\n").length;
  const routes: RawRoute[] = [];
  forEachLine(content, (line, lineNumber) => {
    if (lineNumber < headerLines) return;
    const match = SPRING_METHOD.exec(line);
    if (match) {
      const path = FIRST_STRING.exec(match[2] ?? "")?.[1] ?? "";
      routes.push({ method: toMethod(match[1]!), path: `${prefix}/${path}`, framework: "spring", line: lineNumber });
    }
  });
  return routes;
}

function extractGoRoutes(content: string): RawRoute[] {
  const routes: RawRoute[] = [];
  forEachLine(content, (line, lineNumber) => {
    const route = GO_ROUTE.exec(line);
    if (route) routes.push({ method: toMethod(route[1]!), path: route[2]!, framework: "go-router", line: lineNumber });
    const handle = GO_HANDLE.exec(line);
    if (handle) {
      // Go 1.22 patterns may carry a method: "GET /items/{id}".
      const [first, second] = handle[1]!.split(" ");
      const method = second === undefined ? "ANY" : toMethod(first!);
      routes.push({ method, path: second ?? first!, framework: "net/http", line: lineNumber });
    }
  });
  return routes;
}

const RAILS_RESOURCE_ACTIONS: ReadonlyArray<readonly [HttpMethod, string]> = [
  ["GET", ""],
  ["POST", ""],
  ["GET", "/:id"],
  ["PATCH", "/:id"],
  ["DELETE", "/:id"]
];

function extractRailsRoutes(content: string): RawRoute[] {
  if (!content.includes("routes.draw")) return [];
  const routes: RawRoute[] = [];
  forEachLine(content, (line, lineNumber) => {
    const route = RAILS_ROUTE.exec(line);
    if (route) routes.push({ method: toMethod(route[1]!), path: route[2]!, framework: "rails", line: lineNumber });
    const resource = RAILS_RESOURCES.exec(line);
    if (resource) {
      for (const [method, suffix] of RAILS_RESOURCE_ACTIONS) {
        routes.push({ method, path: `/${resource[1]}${suffix}`, framework: "rails", line: lineNumber });
      }
    }
  });
  return routes;
}

/**
 * Resolves Express-style mounts: `app.use("/api/users", usersRouter)` where `usersRouter` is imported
 * from `./routes/users`. Returns, per router file, the prefix for each receiver (`*` = any receiver).
 */
function resolveMountPrefixes(contents: ReadonlyMap<string, string>): Map<string, Map<string, string>> {
  const prefixes = new Map<string, Map<string, string>>();
  for (const [file, content] of contents) {
    if (!content.includes(".use(")) continue;
    const imports = importedFiles(file, content, contents);
    for (const mount of content.matchAll(JS_MOUNT)) {
      const target = imports.get(mount[2]!);
      if (target === undefined) continue;
      const perReceiver = prefixes.get(target) ?? new Map<string, string>();
      perReceiver.set("*", mount[1]!);
      prefixes.set(target, perReceiver);
    }
  }
  return prefixes;
}

function importedFiles(file: string, content: string, contents: ReadonlyMap<string, string>): Map<string, string> {
  const imports = new Map<string, string>();
  for (const pattern of [JS_IMPORT, JS_REQUIRE]) {
    for (const match of content.matchAll(pattern)) {
      const resolved = resolveModule(posix.join(dirname(file), match[2]!), contents);
      if (resolved !== undefined) imports.set(match[1]!, resolved);
    }
  }
  return imports;
}

function resolveModule(base: string, contents: ReadonlyMap<string, string>): string | undefined {
  const stem = base.replace(/\.[cm]?[jt]s$/, "");
  const candidates = [base, ...[".ts", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"].map((ext) => stem + ext)];
  return candidates.find((candidate) => contents.has(candidate));
}
