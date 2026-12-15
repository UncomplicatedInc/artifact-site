import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { RbacQuery } from "@/lib/rbac-store";
import { mainPasscodeKeyReadiness, mainPasscodeKeys } from "@/lib/main-passcode-keys";

// Moves saved main-link passcodes from the key that release 0024 generated and stored in the
// database (`main_passcode_secret`) to the operator's ARTIFACT_PASSCODE_RECOVERY_KEY, then retires
// both legacy secrets: the stored key (table dropped) and the unkeyed SHA-256 verifier column
// `main_link_passcodes.passcode_hash`, which a copy of the database alone could reverse for a
// six-character code. The cookie-signing key is never used here.
//
// The legacy key is read only inside this migration. Every row keeps its site_id and id, and its
// code: only the ciphertext changes, in place. The migration runs inside the driver's migration
// transaction and lock. It first checks every row; if any row cannot be read with the recovery key
// or the stored key, or does not decrypt to a valid code, it stops startup with an error naming the
// affected sites (never keys or codes), and the transaction leaves every row, the stored key and
// the verifier column exactly as they were, with the migration unrecorded, so a repaired database
// can be retried. When saved passcodes still need converting but the keys are not configured, it
// returns `false`, so it is not recorded and the next start tries again. The table is dropped, not
// emptied, so an older replica still running cannot quietly generate a new stored key.
//
// The storage format is copied here on purpose: a migration is a snapshot of the format it
// converts, and must not change if the runtime format later does.
export const statements = [
  "main-passcode-recovery-key: re-encrypt main_link_passcodes.ciphertext from main_passcode_secret to ARTIFACT_PASSCODE_RECOVERY_KEY (aes-256-gcm, aad main-passcode-v1|site_id|id); stop on any unreadable row; then retire passcode_hash and the stored key",
  "ALTER TABLE main_link_passcodes DROP COLUMN passcode_hash",
  "DROP TABLE IF EXISTS main_passcode_secret",
];
const CODE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/; // createPasscode's alphabet and length in release 0024

/** Thrown to stop startup; the message names sites and counts only, never keys or codes. */
export class MainPasscodeUpgradeError extends Error {
  constructor(readonly siteIds: string[]) {
    super(`[migrations] 0025-main-passcode-recovery-key stopped: ${siteIds.length} saved passcode(s) cannot be read with the recovery key or the stored key ` +
      `(sites: ${siteIds.slice(0, 20).join(", ")}${siteIds.length > 20 ? ", ..." : ""}). Nothing was changed; repair or remove these rows, then start again.`);
    this.name = "MainPasscodeUpgradeError";
  }
}

function aad(siteId: string, id: string) { return Buffer.from(`main-passcode-v1|${siteId}|${id}`); }
function open(key: Buffer | null, siteId: string, id: string, ciphertext: string): string | null {
  if (!key) return null;
  try {
    const bytes = Buffer.from(ciphertext, "base64url");
    if (bytes.length < 29) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAAD(aad(siteId, id));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const code = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString();
    return CODE.test(code) ? code : null;
  } catch {
    return null;
  }
}
function seal(key: Buffer, siteId: string, id: string, code: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad(siteId, id));
  const body = Buffer.concat([cipher.update(code), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}

async function legacyTableExists(q: RbacQuery, dialect: "postgres" | "sqlite") {
  if (dialect === "sqlite")
    return (await q("SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'")).length > 0;
  const [row] = await q("SELECT to_regclass('main_passcode_secret') IS NOT NULL AS present");
  return row?.present === true;
}
async function verifierColumnExists(q: RbacQuery, dialect: "postgres" | "sqlite") {
  if (dialect === "sqlite")
    return (await q("SELECT name FROM pragma_table_info('main_link_passcodes') WHERE name='passcode_hash'")).length > 0;
  return (await q("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes' AND column_name='passcode_hash'")).length > 0;
}

/** Returns false when conversion must wait for the keys; the caller then leaves it unrecorded. */
export async function up(q: RbacQuery, dialect: "postgres" | "sqlite"): Promise<boolean> {
  const legacyTable = await legacyTableExists(q, dialect);
  // Every saved row is validated, whether or not the previous key table is still present: a missing
  // key table is lost metadata, not proof that no saved passcode needs it.
  const rows = await q("SELECT site_id,id,ciphertext FROM main_link_passcodes ORDER BY site_id");
  if (rows.length) {
    const readiness = mainPasscodeKeyReadiness();
    if (!readiness.ready) {
      console.warn(
        `[migrations] 0025-main-passcode-recovery-key waiting: ${readiness.problems.map(p => `${p.variable} ${p.reason}`).join(", ")}. ` +
        "Saved passcodes stay unconverted, and managers cannot view them, until a start with both passcode keys.",
      );
      return false;
    }
    const { recovery } = mainPasscodeKeys();
    const [legacy] = legacyTable ? await q("SELECT secret FROM main_passcode_secret WHERE id='active'") : [];
    const legacyHex = legacy ? String(legacy.secret) : "";
    const legacyKey = /^[0-9a-fA-F]{64}$/.test(legacyHex) ? Buffer.from(legacyHex, "hex") : null;
    // Pass 1: decide every row before changing any.
    const pending: Array<{ siteId: string; id: string; code: string }> = [];
    const unreadable: string[] = [];
    for (const row of rows) {
      const siteId = String(row.site_id), id = String(row.id), ciphertext = String(row.ciphertext);
      if (open(recovery, siteId, id, ciphertext) !== null) continue; // already under the recovery key
      const code = open(legacyKey, siteId, id, ciphertext);
      if (code === null) unreadable.push(siteId);
      else pending.push({ siteId, id, code });
    }
    if (unreadable.length) {
      const error = new MainPasscodeUpgradeError(unreadable);
      console.error(error.message);
      throw error;
    }
    // Pass 2: convert, verifying each result before it is written.
    for (const { siteId, id, code } of pending) {
      const converted = seal(recovery, siteId, id, code);
      if (open(recovery, siteId, id, converted) !== code) throw new Error("Passcode conversion failed verification");
      await q("UPDATE main_link_passcodes SET ciphertext=$1 WHERE site_id=$2 AND id=$3", [converted, siteId, id]);
    }
  }
  if (await verifierColumnExists(q, dialect)) await q(statements[1]);
  await q(statements[2]);
  return true;
}
