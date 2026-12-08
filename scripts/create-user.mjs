/**
 * Create or reset a staff account with a bcrypt-hashed password.
 *
 *   NEW_USER_PASSWORD='...' npm run user:create -- --username abebe --email abebe@example.org \
 *     --name "Abebe K." --role MIDWIFE [--facility WUSH-001] [--reset]
 *
 * The password is read from NEW_USER_PASSWORD so it never appears in shell history
 * as a command-line argument.
 */
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const ROLES = ["ADMIN", "MIDWIFE", "SUPERVISOR", "RESEARCHER"];

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const username = arg("username");
  const email = arg("email");
  const fullName = arg("name") || username;
  const role = (arg("role") || "MIDWIFE").toUpperCase();
  const facilityCode = arg("facility") || process.env.DEFAULT_FACILITY_CODE || "WUSH-001";
  const reset = process.argv.includes("--reset");
  const password = process.env.NEW_USER_PASSWORD;

  if (!username || !email) throw new Error("--username and --email are required.");
  if (!ROLES.includes(role)) throw new Error(`--role must be one of ${ROLES.join(", ")}.`);
  if (!password || password.length < 10) throw new Error("Set NEW_USER_PASSWORD (at least 10 characters).");

  const prisma = new PrismaClient();
  try {
    const facility = await prisma.facility.findUnique({ where: { code: facilityCode } });
    const hash = await bcrypt.hash(password, 12);
    const existing = await prisma.user.findUnique({ where: { username } });
    if (existing && !reset) throw new Error(`User "${username}" exists. Pass --reset to change the password/role.`);
    await prisma.user.upsert({
      where: { username },
      update: { password: hash, role, email, fullName, active: true, failedLoginCount: 0, lockedUntil: null },
      create: { username, email, fullName, role, password: hash, facilityId: facility?.id ?? null },
    });
    console.log(`${existing ? "Updated" : "Created"} ${role} user "${username}".`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
