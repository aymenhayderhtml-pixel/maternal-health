#!/usr/bin/env node
// Build entry point (`npm run build`), safe for Vercel:
//
// 1. Migrations run only for production deploys (VERCEL_ENV=production) or when
//    MIGRATE_ON_BUILD=1. Preview deployments never touch the database schema,
//    because they usually share the production DATABASE_URL.
// 2. DIRECT_URL falls back to DATABASE_URL when it is not set (fine for a database
//    without a connection pooler).
// 3. A database created earlier with `prisma db push` (tables exist, but no
//    migration history) is baselined automatically: 0_baseline is marked as
//    applied, so only the new migrations run.
import { execSync } from "node:child_process";

const run = (cmd, env = process.env) => execSync(cmd, { stdio: "inherit", env });

run("npx prisma generate");

const onVercel = Boolean(process.env.VERCEL);
const shouldMigrate =
  process.env.MIGRATE_ON_BUILD === "1" || (onVercel && process.env.VERCEL_ENV === "production");

if (!shouldMigrate) {
  console.log(
    `[build] Skipping database migrations (${onVercel ? `VERCEL_ENV=${process.env.VERCEL_ENV}` : "local build"}). ` +
      "Set MIGRATE_ON_BUILD=1 to force."
  );
} else if (!process.env.DATABASE_URL) {
  console.error("[build] DATABASE_URL is not set; cannot run migrations.");
  process.exit(1);
} else {
  const env = { ...process.env };
  if (!env.DIRECT_URL) {
    console.warn("[build] DIRECT_URL not set; using DATABASE_URL for migrations.");
    env.DIRECT_URL = env.DATABASE_URL;
  }

  const { PrismaClient } = await import("@prisma/client");
  const prisma = new PrismaClient({ datasources: { db: { url: env.DIRECT_URL } } });
  let needsBaseline = false;
  let failedRetryable = [];
  try {
    const [row] = await prisma.$queryRawUnsafe(`
      SELECT to_regclass('"_prisma_migrations"') IS NOT NULL AS has_history,
             to_regclass('"Participant"') IS NOT NULL AS has_tables,
             to_regclass('"AllocationSlot"') IS NOT NULL AS hardened`);
    needsBaseline = row.has_tables && !row.has_history;

    // Pre-flight for 1_integrity_hardening: data a clinician must fix first.
    // (The migration checks this too, but Postgres hides its message behind
    // "current transaction is aborted".)
    if (row.has_tables && !row.hardened) {
      const dup = await prisma.$queryRawUnsafe(`
        SELECT p."publicCode" AS code FROM "Pregnancy" g JOIN "Participant" p ON p.id = g."participantId"
        WHERE g.outcome = 'ongoing' GROUP BY p."publicCode" HAVING COUNT(*) > 1`);
      if (dup.length > 0) {
        console.error(
          `[build] Cannot migrate: ${dup.length} participant(s) have more than one ongoing pregnancy ` +
            `(${dup.map((d) => d.code).join(", ")}). Record the outcome of the older pregnancy, then redeploy. ` +
            "The database was not changed."
        );
        process.exit(1);
      }
    }

    // A failed migration blocks every later deploy (P3009). Migrations wrapped in
    // BEGIN/COMMIT roll back completely on failure, so they can be safely retried.
    if (row.has_history) {
      const failed = await prisma.$queryRawUnsafe(
        `SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL`
      );
      const { readFileSync } = await import("node:fs");
      for (const { migration_name: name } of failed) {
        let sql = "";
        try {
          sql = readFileSync(`prisma/migrations/${name}/migration.sql`, "utf8");
        } catch {}
        if (/^BEGIN;$/m.test(sql) && /^COMMIT;$/m.test(sql)) failedRetryable.push(name);
        else console.warn(`[build] Migration ${name} previously failed and is not transactional; resolve it manually.`);
      }
    }
  } finally {
    await prisma.$disconnect();
  }

  if (needsBaseline) {
    console.log("[build] Existing database without migration history: marking 0_baseline as applied.");
    run("npx prisma migrate resolve --applied 0_baseline", env);
  }
  for (const name of failedRetryable) {
    console.log(`[build] Retrying ${name} (it failed before and was rolled back in full).`);
    run(`npx prisma migrate resolve --rolled-back ${name}`, env);
  }
  run("npx prisma migrate deploy", env);
}

run("npx next build");
