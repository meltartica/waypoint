import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

/**
 * Connections this process may hold open against Postgres.
 *
 * The pool used to be unbounded, which is the worst of both worlds under load:
 * every concurrent request that touched the database opened another connection,
 * so Postgres spent its time context-switching and eventually refused
 * connections outright (`too many clients already`), and each replica multiplied
 * the problem by making its own full set.
 *
 * The default is deliberately small. A gateway query is short (a key lookup, a
 * request-log insert), and 10 connections serve hundreds of concurrent streams
 * because a stream holds a connection only for the parts of the request that
 * query - not for the seconds the model takes to answer. Raise it via
 * `DATABASE_POOL_MAX` if the deployment has a bigger Postgres budget.
 *
 * MUST stay comfortably below the server's `max_connections` divided by the
 * replica count. PgBouncer in front of Postgres (the `pgbouncer` compose
 * profile) is what lets this value stay small while replicas grow.
 */
function readPoolMax(): number {
  const raw = Number(process.env.DATABASE_POOL_MAX);
  if (!Number.isFinite(raw) || raw < 1) {
    if (process.env.DATABASE_POOL_MAX !== undefined) {
      console.warn(
        `DATABASE_POOL_MAX=${process.env.DATABASE_POOL_MAX} is not a positive number; using 10.`,
      );
    }
    return 10;
  }
  return Math.floor(raw);
}

export const databasePoolMax = readPoolMax();

function createPrismaClient() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL environment variable is not set");
  }

  const adapter = new PrismaPg({
    connectionString,
    max: databasePoolMax,
    /*
     * A connection stuck in a request that has already been answered is worse
     * than a failed query: it holds a slot the next request needs. These bound
     * the two ways that happens - a query that never returns, and a socket that
     * is open but dead.
     */
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development" ? ["query"] : [],
  });
}

/**
 * Lazily built on first property access. Importing a service module must not
 * require a database: pure tests import pricing, quota, OAuth and OIDC helpers
 * that live beside Prisma calls, and an eager client made every one of them
 * fail when DATABASE_URL was absent even though no query ran.
 */
function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createPrismaClient();
  }
  return globalForPrisma.prisma;
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = getPrismaClient();
    const value = Reflect.get(client, property, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});
