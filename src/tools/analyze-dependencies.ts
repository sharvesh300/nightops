import type { Dependency, DependencyCategory, DependencyReport, RepositoryScan } from "../domain/types.ts";
import { readDependencies } from "./manifests.ts";

/** Known package names (or name fragments for Go/Maven coordinates) and what they tell a performance tester. */
const CATEGORY_TABLE: ReadonlyArray<readonly [DependencyCategory, readonly string[]]> = [
  ["web-framework", ["express", "fastify", "koa", "@nestjs/core", "hono", "@hapi/hapi", "fastapi", "flask", "django", "starlette", "gin-gonic/gin", "labstack/echo", "go-chi/chi", "gofiber/fiber", "spring-boot-starter-web", "spring-boot-starter-webflux", "rails", "sinatra"]],
  ["orm", ["prisma", "@prisma/client", "typeorm", "sequelize", "knex", "mongoose", "drizzle-orm", "@mikro-orm/core", "objection", "sqlalchemy", "peewee", "tortoise-orm", "gorm.io/gorm", "spring-boot-starter-data-jpa", "hibernate-core", "activerecord"]],
  ["datastore", ["pg", "postgres", "mysql", "mysql2", "mongodb", "sqlite3", "better-sqlite3", "mssql", "oracledb", "cassandra-driver", "@elastic/elasticsearch", "psycopg2", "psycopg2-binary", "psycopg", "asyncpg", "pymysql", "pymongo", "motor", "jackc/pgx", "lib/pq", "go-sql-driver/mysql", "mongo-driver", "postgresql", "mysql-connector-java", "pg-promise"]],
  ["cache", ["redis", "ioredis", "memcached", "node-cache", "lru-cache", "keyv", "cache-manager", "django-redis", "aiocache", "cachetools", "go-redis", "redis/go-redis", "spring-boot-starter-cache", "spring-boot-starter-data-redis", "dalli"]],
  ["queue", ["bull", "bullmq", "amqplib", "kafkajs", "@aws-sdk/client-sqs", "nats", "celery", "rq", "dramatiq", "kombu", "pika", "confluent-kafka", "segmentio/kafka-go", "streadway/amqp", "spring-kafka", "spring-boot-starter-amqp", "sidekiq"]],
  ["http-client", ["axios", "node-fetch", "got", "undici", "superagent", "ky", "requests", "httpx", "aiohttp", "urllib3", "go-resty/resty", "spring-boot-starter-webflux", "faraday", "httparty"]],
  ["auth-crypto", ["bcrypt", "bcryptjs", "argon2", "jsonwebtoken", "jose", "passport", "pyjwt", "passlib", "golang-jwt/jwt", "spring-boot-starter-security", "devise"]],
  ["observability", ["prom-client", "@opentelemetry/api", "@opentelemetry/sdk-node", "pino", "winston", "dd-trace", "newrelic", "prometheus-client", "prometheus_client", "opentelemetry-api", "sentry-sdk", "@sentry/node", "prometheus/client_golang", "micrometer-core"]]
];

export function categorize(name: string): DependencyCategory {
  // Go modules carry their major version as a path suffix: github.com/redis/go-redis/v9.
  const lower = name.toLowerCase().replace(/\/v\d+$/, "");
  for (const [category, names] of CATEGORY_TABLE) {
    if (names.some((known) => lower === known || lower.endsWith(`/${known}`) || lower.endsWith(`:${known}`))) return category;
  }
  return "other";
}

export function analyzeDependencies(scan: Pick<RepositoryScan, "repoPath" | "manifests">): DependencyReport {
  const seen = new Set<string>();
  const dependencies: Dependency[] = [];
  for (const raw of readDependencies(scan.repoPath, scan.manifests)) {
    const key = `${raw.ecosystem}:${raw.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dependencies.push({ ...raw, category: categorize(raw.name) });
  }
  dependencies.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
  const byCategory: Partial<Record<DependencyCategory, string[]>> = {};
  for (const dep of dependencies) {
    if (dep.category === "other") continue;
    const names = byCategory[dep.category] ?? [];
    names.push(dep.name);
    byCategory[dep.category] = names;
  }
  return {
    dependencies,
    byCategory,
    hasDatastore: Boolean(byCategory.datastore ?? byCategory.orm),
    hasCache: Boolean(byCategory.cache),
    hasQueue: Boolean(byCategory.queue)
  };
}
