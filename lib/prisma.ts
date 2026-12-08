import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

export const prisma =
  globalForPrisma.prisma ||
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

// Reuse one client per runtime instance (dev hot-reload and warm serverless
// invocations alike). Connection limits on Vercel are handled by the pooled
// DATABASE_URL (?pgbouncer=true&connection_limit=1).
globalForPrisma.prisma = prisma;

export default prisma;
