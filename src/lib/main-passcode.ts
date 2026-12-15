import "server-only";
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createId, rbacQuery } from "@/lib/db";
import type { RbacQuery } from "@/lib/rbac-store";
import type { Site } from "@/lib/types";
import { createPasscode } from "@/lib/share";
import { safeEqual } from "@/lib/crypto";
import { isSecureRequest } from "@/lib/http";
import { mainSharingActive } from "@/lib/sharing-read";
import { tenantActive } from "@/lib/rbac-access";
import { MAIN_PASSCODE_KEY_ENV, mainPasscodeKeys, MainPasscodeKeysUnavailableError } from "@/lib/main-passcode-keys";

type Passcode = { id: string; ciphertext: string };
const ttl = 12 * 60 * 60 * 1000;
// Keys come only from the operator's environment (lib/main-passcode-keys): the recovery key
// encrypts passcodes for manager recovery and the cookie key signs admission cookies. Nothing here
// generates or stores a key, and an unusable key refuses the operation instead of falling back.
// Only the recovery-key ciphertext is stored: no unkeyed digest of a six-character code, which a
// copy of the database alone could reverse.
async function stored(siteId: string, q: RbacQuery): Promise<Passcode | null> {
  const [row] = await q("SELECT id,ciphertext FROM main_link_passcodes WHERE site_id=$1", [siteId]);
  return row ? row as unknown as Passcode : null;
}
function aad(siteId: string, id: string) { return Buffer.from(`main-passcode-v1|${siteId}|${id}`); }
/** Decrypts a stored passcode; throws when the recovery key does not open it. */
function decrypt(recovery: Buffer, siteId: string, row: Passcode): string {
  const bytes = Buffer.from(row.ciphertext, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", recovery, bytes.subarray(0, 12));
  cipher.setAAD(aad(siteId, row.id));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
}
function normalize(code: string) { return code.trim().toUpperCase(); }
/** Only call after checking site.sharing.manage; never include in public sharing state. */
export async function managedMainPasscode(siteId: string, q: RbacQuery = rbacQuery): Promise<string | null> {
  const row = await stored(siteId, q);
  if (!row) return null;
  const { recovery } = mainPasscodeKeys();
  return decrypt(recovery, siteId, row);
}
/**
 * Checks a visitor's passcode against the stored one, which only the external recovery key opens.
 * Both sides are compared as recovery-keyed HMACs of equal length, in constant time. A missing or
 * non-matching recovery key refuses (MainPasscodeKeysUnavailableError) rather than guessing.
 */
export function verifyMainPasscode(siteId: string, row: Passcode, submitted: string): boolean {
  const { recovery } = mainPasscodeKeys();
  let expected: string;
  try { expected = decrypt(recovery, siteId, row); }
  catch { throw new MainPasscodeKeysUnavailableError([{ variable: MAIN_PASSCODE_KEY_ENV.recovery, reason: "mismatched" }]); }
  const mac = (code: string) => createHmac("sha256", recovery).update(`main-passcode-verify-v1|${siteId}|${row.id}|${normalize(code)}`).digest();
  return timingSafeEqual(mac(submitted), mac(expected));
}
/** Run inside the sharing transaction: enabling generates once; leaving destroys old proof. */
export async function syncMainPasscode(q: RbacQuery, siteId: string, enabled: boolean, reset = false) {
  if (!enabled) { await q("DELETE FROM main_link_passcodes WHERE site_id=$1", [siteId]); return; }
  const old = await stored(siteId, q);
  if (old && !reset) return;
  // Both keys are needed before a passcode exists: one to recover it, one to admit with it.
  const { recovery } = mainPasscodeKeys();
  // A reset never reissues the code it replaces (when the old one can still be read).
  let previous: string | null = null;
  if (old) { try { previous = decrypt(recovery, siteId, old); } catch { previous = null; } }
  let code = createPasscode();
  while (previous !== null && normalize(code) === normalize(previous)) code = createPasscode();
  const id = createId("mcode"), nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", recovery, nonce);
  cipher.setAAD(aad(siteId, id));
  const ciphertext = Buffer.concat([cipher.update(code), cipher.final()]);
  await q("INSERT INTO main_link_passcodes(site_id,id,ciphertext) VALUES($1,$2,$3) ON CONFLICT(site_id) DO UPDATE SET id=excluded.id,ciphertext=excluded.ciphertext", [siteId, id, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url")]);
}
export async function activeMainPasscode(site: Site): Promise<Passcode | null> {
  if (site.deletedAt || site.takenDownAt || !(await tenantActive(site.tenantId)) || !(await mainSharingActive(site))) return null;
  const [state] = await rbacQuery("SELECT audience FROM site_sharing_state WHERE site_id=$1", [site.id]);
  return state?.audience === "passcode" ? stored(site.id, rbacQuery) : null;
}
function cookieName(request: Request, siteId: string) { return `${isSecureRequest(request) ? "__Host-" : ""}ah_main_${siteId}`; }
function proof(cookieKey: Buffer, siteId: string, id: string, expires: number) {
  return createHmac("sha256", cookieKey).update(`main-passcode-cookie-v1|${siteId}|${id}|${expires}`).digest("base64url");
}
export async function mainPasscodeCookie(request: Request, site: Site, id: string) {
  const { cookie } = mainPasscodeKeys();
  const expires = Date.now() + ttl;
  return `${cookieName(request, site.id)}=${expires}.${proof(cookie, site.id, id, expires)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttl / 1000}${isSecureRequest(request) ? "; Secure" : ""}`;
}
export async function admittedMainPasscode(request: Request, site: Site): Promise<Passcode | null> {
  // Ordinary visitors carry no passcode cookie; do not add database reads to their access path.
  const prefix = `${cookieName(request, site.id)}=`;
  const matches = (request.headers.get("cookie") ?? "").split(";").map(v => v.trim()).filter(v => v.startsWith(prefix));
  if (matches.length !== 1) return null;
  const [expiry, digest, ...extra] = matches[0].slice(prefix.length).split(".");
  const expires = Number(expiry);
  if (extra.length || !Number.isSafeInteger(expires) || expires <= Date.now() || expires > Date.now() + ttl || !digest) return null;
  let cookieKey: Buffer;
  try { cookieKey = mainPasscodeKeys().cookie; }
  catch (error) {
    // Readers are denied, not failed: without the keys no admission cookie can be trusted.
    if (error instanceof MainPasscodeKeysUnavailableError) return null;
    throw error;
  }
  const row = await activeMainPasscode(site);
  if (!row) return null;
  return safeEqual(digest, proof(cookieKey, site.id, row.id, expires)) ? row : null;
}
export async function mainPasscodeRole(request: Request, site: Site) {
  if (!(await admittedMainPasscode(request, site))) return null;
  const [row] = await rbacQuery("SELECT comments FROM site_sharing_state WHERE site_id=$1", [site.id]);
  return Number(row?.comments) ? "commenter" as const : "viewer" as const;
}
