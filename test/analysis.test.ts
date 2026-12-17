import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { analyzeDependencies, categorize } from "../src/tools/analyze-dependencies.ts";
import { detectConcerns, redact } from "../src/tools/detect-concerns.ts";
import { isTestFile, readRepoFile, resolveRepoRoot, walkRepository } from "../src/tools/fs-walk.ts";
import { mapEndpoints, normalizePath } from "../src/tools/map-endpoints.ts";
import { scanRepository } from "../src/tools/scan-repository.ts";
import { EXPRESS_FIXTURE, FASTAPI_FIXTURE, tempDir } from "./helpers/harness.ts";

function repo(files: Record<string, string>): string {
  const root = tempDir("repo");
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

const endpointIds = (root: string): string[] => mapEndpoints(scanRepository(root)).map((endpoint) => endpoint.id);

test("scan inventories languages, frameworks and manifests, skipping tests and dependency folders", () => {
  const scan = scanRepository(EXPRESS_FIXTURE);
  assert.equal(scan.repoName, "express-api");
  assert.deepEqual(scan.frameworks, ["express"]);
  assert.deepEqual(scan.languages, { JavaScript: 3 });
  assert.deepEqual(scan.manifests, ["package.json"]);
  assert.deepEqual(scan.sourceFiles, ["src/app.js", "src/routes/orders.js", "src/routes/users.js"]);
  assert.equal(scan.truncated, false);
});

test("scan refuses a path that is not a directory", () => {
  assert.throws(() => scanRepository(join(EXPRESS_FIXTURE, "package.json")), /not a directory/);
  assert.throws(() => resolveRepoRoot(join(EXPRESS_FIXTURE, "missing")), /not a directory/);
});

test("walk stops at the file cap and reports truncation; reads stay inside the root", () => {
  const root = repo({ "a.js": "", "b.js": "", "c.js": "", "node_modules/x/index.js": "" });
  symlinkSync(join(root, "a.js"), join(root, "link.js"));
  assert.deepEqual(walkRepository(root), { files: ["a.js", "b.js", "c.js"], truncated: false });
  assert.equal(walkRepository(root, 2).truncated, true);
  assert.equal(readRepoFile(root, "../outside.js"), undefined);
  assert.equal(readRepoFile(root, "missing.js"), undefined);
  writeFileSync(join(root, "big.js"), "x".repeat(600 * 1024));
  assert.equal(readRepoFile(root, "big.js"), undefined, "oversized files are skipped");
});

test("test files are recognised across ecosystems", () => {
  for (const file of ["src/a.test.ts", "src/a.spec.js", "tests/test_api.py", "pkg/api_test.go", "test/x.js", "__tests__/y.ts"]) {
    assert.equal(isTestFile(file), true, file);
  }
  assert.equal(isTestFile("src/contest.ts"), false);
});

test("express routes pick up router mount prefixes from require and import", () => {
  assert.deepEqual(endpointIds(EXPRESS_FIXTURE), [
    "GET /api/orders",
    "POST /api/orders",
    "GET /api/users",
    "GET /api/users/:id",
    "POST /auth/login",
    "GET /health"
  ]);
});

test("HTTP client calls are not mistaken for routes", () => {
  const root = repo({ "src/client.ts": "await axios.get('/remote');\nconst r = await http.post('/x');\nmap.get('/key');\n" });
  assert.deepEqual(endpointIds(root), []);
});

test("NestJS controllers combine the controller and method paths", () => {
  const root = repo({
    "src/users.controller.ts": "@Controller('users')\nexport class UsersController {\n  @Get()\n  list() {}\n  @Get(':id')\n  one() {}\n  @Post()\n  create() {}\n}\n"
  });
  assert.deepEqual(endpointIds(root), ["GET /users", "POST /users", "GET /users/:id"]);
});

test("FastAPI routers apply their prefix", () => {
  assert.deepEqual(endpointIds(FASTAPI_FIXTURE), ["GET /healthz", "GET /items", "GET /items/{item_id}", "PUT /items/{item_id}"]);
});

test("Flask routes read methods lists and blueprint prefixes", () => {
  const root = repo({
    "app.py": "bp = Blueprint('orders', __name__, url_prefix='/orders')\n@app.route('/')\ndef index(): pass\n@bp.route('/<int:id>', methods=['GET', 'DELETE'])\ndef order(id): pass\n@bp.route('/x', methods=[])\ndef x(): pass\n"
  });
  assert.deepEqual(endpointIds(root), ["GET /", "DELETE /orders/<int:id>", "GET /orders/<int:id>", "GET /orders/x"]);
});

test("Django urlpatterns become ANY endpoints", () => {
  const root = repo({ "shop/urls.py": "urlpatterns = [\n    path('products/', views.list),\n    re_path(r'^orders/$', views.orders),\n]\n" });
  const scan = scanRepository(root);
  assert.ok(scan.frameworks.includes("django"));
  assert.deepEqual(endpointIds(root), ["ANY /orders", "ANY /products"]);
});

test("Spring controllers combine the class mapping with method mappings", () => {
  const root = repo({
    "src/main/java/Api.java": '@RestController\n@RequestMapping("/api/v1")\npublic class Api {\n  @GetMapping("/books")\n  List<Book> books() {}\n  @PostMapping(value = "/books")\n  Book add() {}\n  @DeleteMapping\n  void clear() {}\n}\n'
  });
  assert.deepEqual(endpointIds(root), ["DELETE /api/v1", "GET /api/v1/books", "POST /api/v1/books"]);
});

test("Go routers and net/http patterns, including Go 1.22 method patterns", () => {
  const root = repo({
    "main.go": 'r.GET("/ping", ping)\nr.Post("/users", create)\nhttp.HandleFunc("/legacy", legacy)\nmux.HandleFunc("GET /items/{id}", item)\n'
  });
  assert.deepEqual(endpointIds(root), ["GET /items/{id}", "ANY /legacy", "GET /ping", "POST /users"]);
});

test("Rails routes expand resources", () => {
  const root = repo({ "config/routes.rb": "Rails.application.routes.draw do\n  get '/status', to: 'status#show'\n  resources :posts\nend\n" });
  assert.ok(scanRepository(root).frameworks.includes("rails"));
  assert.deepEqual(endpointIds(root), ["GET /posts", "POST /posts", "DELETE /posts/:id", "GET /posts/:id", "PATCH /posts/:id", "GET /status"]);
});

test("paths are normalised", () => {
  assert.equal(normalizePath("//api///users/"), "/api/users");
  assert.equal(normalizePath(""), "/");
});

test("dependency manifests across ecosystems are parsed and categorised", () => {
  const root = repo({
    "package.json": JSON.stringify({ dependencies: { express: "^4", ioredis: "^5", nope: 1 }, optionalDependencies: { bullmq: "^5" } }),
    "svc/requirements.txt": "Django==5.0  # web\npsycopg2-binary>=2.9\n-r base.txt\ncelery[redis]\n",
    "svc/pyproject.toml": '[project]\ndependencies = [\n  "httpx>=0.27",\n]\n[tool.poetry.dependencies]\npython = "^3.12"\nsqlalchemy = "^2.0"\n[tool.poetry.dev-dependencies]\npytest = "^8"\n',
    "go/go.mod": "module x\nrequire (\n\tgithub.com/gin-gonic/gin v1.10.0\n\tgithub.com/redis/go-redis/v9 v9.5.1\n)\n",
    "java/pom.xml": "<dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency><dependency><artifactId>postgresql</artifactId><version>42</version></dependency>",
    "kt/build.gradle.kts": 'implementation("org.springframework.kafka:spring-kafka:3.1.0")\n',
    "rb/Gemfile": "gem 'rails', '7.1'\ngem 'sidekiq'\n",
    "bad/package.json": "{ not json"
  });
  const report = analyzeDependencies(scanRepository(root));
  assert.deepEqual(report.byCategory, {
    cache: ["github.com/redis/go-redis/v9", "ioredis"],
    datastore: ["postgresql", "psycopg2-binary"],
    "http-client": ["httpx"],
    orm: ["sqlalchemy"],
    queue: ["bullmq", "celery", "org.springframework.kafka:spring-kafka", "sidekiq"],
    "web-framework": ["django", "express", "github.com/gin-gonic/gin", "org.springframework.boot:spring-boot-starter-web", "rails"]
  });
  assert.equal(report.hasDatastore && report.hasCache && report.hasQueue, true);
  assert.ok(!report.dependencies.some((dep) => dep.name === "pytest" || dep.name === "python" || dep.name === "nope"));
  assert.deepEqual(scanRepository(root).frameworks, ["django", "express", "gin", "rails", "spring"]);
  assert.equal(categorize("left-pad"), "other");
});

test("concerns carry file:line evidence, endpoint attribution and risk scores", () => {
  const scan = scanRepository(EXPRESS_FIXTURE);
  const endpoints = mapEndpoints(scan);
  const report = detectConcerns(scan, endpoints, analyzeDependencies(scan));
  assert.deepEqual(
    report.concerns.map((c) => [c.id, c.rule, `${c.file}:${c.line}`, c.endpointIds.join(",")]),
    [
      ["C001", "large-body-limit", "src/app.js:6", ""],
      ["C002", "blocking-io", "src/app.js:12", "POST /auth/login"],
      ["C003", "n-plus-one", "src/routes/orders.js:7", "GET /api/orders"],
      ["C004", "outbound-http-no-timeout", "src/routes/orders.js:13", "POST /api/orders"],
      ["C005", "unbounded-query", "src/routes/users.js:5", "GET /api/users"],
      ["C006", "blocking-io", "src/routes/users.js:11", "GET /api/users/:id"],
      ["C007", "no-cache-layer", "(dependencies):0", "GET /api/orders,GET /api/users,GET /api/users/:id,GET /health"]
    ]
  );
  assert.deepEqual(report.countsBySeverity, { high: 3, medium: 2, low: 2 });
  assert.equal(report.endpointRisk["GET /api/orders"], 6);
  assert.equal(report.endpointRisk["GET /health"], 1);
});

test("python concerns: sleep, unbounded .all(), clients without timeouts; the cache suppresses no-cache-layer", () => {
  const scan = scanRepository(FASTAPI_FIXTURE);
  const report = detectConcerns(scan, mapEndpoints(scan), analyzeDependencies(scan));
  assert.deepEqual(report.concerns.map((c) => c.rule), ["unbounded-query", "blocking-sleep", "outbound-http-no-timeout"]);
});

test("guarded lines, comments and single-route files are handled", () => {
  const root = repo({
    "src/one.js": "const pool = 1;\nrouter.get('/only', h);\n// readFileSync('x') in a comment\nconst r = await axios.get(url, { timeout: 500 });\nconst all = await db.find({});\nconst page = await db.findMany(); // take 10 limit\n"
  });
  const scan = scanRepository(root);
  const endpoints = mapEndpoints(scan);
  const report = detectConcerns(scan, endpoints, { hasCache: true, hasDatastore: true });
  assert.deepEqual(report.concerns.map((c) => [c.rule, c.line, c.endpointIds.join(",")]), [["unbounded-query", 5, "GET /only"]]);
  const multi = scanRepository(repo({ "a.js": "readFileSync('x');\nrouter.get('/a', h);\nrouter.get('/b', h);\n" }));
  const before = detectConcerns(multi, mapEndpoints(multi), { hasCache: false, hasDatastore: false });
  assert.deepEqual(before.concerns[0]?.endpointIds, []);
});

test("secrets and credentials in evidence are masked", () => {
  // Secret-shaped values are assembled at runtime so no credential literal lives in source.
  const fakeKey = ["fake", "key", "0".repeat(16)].join("_");
  const fakeUserInfo = ["user", "x".repeat(8)].join(":");
  assert.equal(redact(`const key = "${fakeKey}";`), `const key = "***";`);
  assert.equal(redact(`url = postgres://${fakeUserInfo}@db.internal:5432/orders`), "url = ***");
  assert.equal(redact("short('ok')"), "short('ok')");
});
