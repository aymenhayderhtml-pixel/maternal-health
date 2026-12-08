import bcrypt from "bcryptjs";

const BCRYPT_ROUNDS = 12;

export async function hashPassword(plain: string): Promise<string> {
  if (plain.length < 10) throw new Error("Passwords must be at least 10 characters.");
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

/**
 * Verifies a password against a stored bcrypt hash. Non-bcrypt (legacy plaintext)
 * values never match: those accounts must be reset with `npm run user:create`.
 */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  if (!/^\$2[aby]\$\d{2}\$/.test(stored)) return false;
  return bcrypt.compare(plain, stored);
}

// A fixed hash used to equalise timing when the username does not exist.
const DUMMY_HASH = "$2a$12$C6UzMDM.H6dfI/f/IKcEeO5Ac9Rn5ZkG7z1UqO6j1uE8hbdXo5fMa";

export async function burnPasswordCheck(plain: string): Promise<void> {
  await bcrypt.compare(plain, DUMMY_HASH);
}
