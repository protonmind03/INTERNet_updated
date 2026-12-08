import { randomInt } from "node:crypto";

/*
|--------------------------------------------------------------------------
| SYSTEM-ISSUED ONE-TIME PASSWORDS (Plan D, Task 5; audit F-25)
|--------------------------------------------------------------------------
|
| Coordinators and admins never choose passwords for another person. The
| server generates a 12-character one-time password, emails it through the
| `accounts.send_otp` job (outside EMAIL_DAILY_LIMIT) or returns a print-once
| slip (audited as `password_slip_printed`), and forces a password change at
| first sign-in in every environment.
|
*/

const UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER = "abcdefghjkmnpqrstuvwxyz";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%&*?";
const ALL = UPPER + LOWER + DIGITS + SYMBOLS;

/** Generates a 12-character one-time password meeting the password policy. */
export function generateOneTimePassword(): string {
  const chars: string[] = [
    UPPER[randomInt(UPPER.length)],
    UPPER[randomInt(UPPER.length)],
    LOWER[randomInt(LOWER.length)],
    LOWER[randomInt(LOWER.length)],
    DIGITS[randomInt(DIGITS.length)],
    DIGITS[randomInt(DIGITS.length)],
    SYMBOLS[randomInt(SYMBOLS.length)],
  ];
  while (chars.length < 12) {
    chars.push(ALL[randomInt(ALL.length)]);
  }
  // Fisher-Yates shuffle with cryptographic randomness.
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
}

// Tracks accounts issued a system OTP so `must_change_password` is enforced
// even outside production (while seeded demo accounts keep their non-prod bypass).
const forcedAccounts = new Set<string>();

function keyOf(role: string, id: string): string {
  return `${role}:${id.trim().toUpperCase()}`;
}

export function markOtpIssued(role: string, id: string): void {
  forcedAccounts.add(keyOf(role, id));
}

export function clearOtpIssued(role: string, id: string): void {
  forcedAccounts.delete(keyOf(role, id));
}

export function isOtpForced(role: string, id: string): boolean {
  return forcedAccounts.has(keyOf(role, id));
}
