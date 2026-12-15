// CodeQL #12, corrective RED (Security-Review #4 verdict 7715917828), part 1.
//
// Protected v2 storage must hold no fast passcode verifier, and normal admission must use only the
// externally keyed recovery data plus a constant-time comparison.
//
// A main-link passcode is six characters from a 32-symbol alphabet (about 2^30 values), so any
// unkeyed digest of it (such as SHA-256) left in the database lets anyone holding a copy of the
// database find the code offline, whatever the external keys are. "v2 storage" is what the
// candidate writes: rows created under the recovery key, and rows rewritten by migration 0025.
//
// Checks:
//  - store scans: no table or column of the whole store holds an unkeyed digest (MD5, SHA-1,
//    SHA-2 family; hex, base64 or base64url; raw or normalized code) or the plaintext code, for
//    newly created rows and for rows converted by the upgrade;
//  - admission uses the recovery data: with the stored verifier column (if any) replaced by inert
//    junk, the right code still admits and a wrong one does not; with a different recovery key the
//    right code is refused without a cookie (safe failure); with the right key it admits again;
//  - constant-time comparison: a successful unlock compares through crypto.timingSafeEqual, and
//    never compares an unkeyed digest of the submitted code.
//
// Synthetic only: random keys per run, codes this test receives from the candidate itself, a fresh
// random stand-in for the previous release's stored key. Nothing is signed, forged or replayed.
// PostgreSQL cases run only when ARTIFACT_DATABASE_URL names a disposable server (own schema).
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

const compared = vi.hoisted(() => ({ calls: [] as Array<[Buffer, Buffer]>, recording: false }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  const timingSafeEqual = (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
    if (compared.recording) compared.calls.push([Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)]);
    return actual.timingSafeEqual(a, b);
  };
  return { ...actual, default: { ...actual, timingSafeEqual }, timingSafeEqual };
});

import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { GET, PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { POST } from "@/app/api/sites/[slug]/main-sharing/unlock/route";

const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL?.startsWith("postgres") ? process.env.ARTIFACT_DATABASE_URL : undefined;
const origin = "https://passcode-v2.test";
const synthetic = () => randomBytes(32).toString("hex");
const owned: Array<() => Promise<void>> = [];
afterEach(async () => {
  compared.recording = false; compared.calls.length = 0;
  await closeDbForTests();
  vi.unstubAllEnvs();
  for (const dispose of owned.splice(0).reverse()) await dispose();
});

type Dialect = "sqlite" | "postgres";
async function useDisposable(dialect: Dialect) {
  await closeDbForTests();
  if (dialect === "postgres") {
    const schema = `v2s_${randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    owned.push(async () => { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
    const url = new URL(pgBaseUrl!); url.searchParams.set("options", `-c search_path=${schema}`);
    vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
    vi.stubEnv("ARTIFACT_DATABASE_URL", url.toString());
  } else {
    const dir = `.data/v2s-${randomUUID()}`;
    owned.push(async () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the file */ } });
    vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
    vi.stubEnv("ARTIFACT_DATA_DIR", dir);
  }
  vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", synthetic());
  vi.stubEnv("ARTIFACT_PASSCODE_COOKIE_KEY", synthetic());
  vi.stubEnv("ARTIFACT_MODERATION", "off");
}

async function passcodeSite() {
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
  const { cookie } = await mintSession(new Request(origin), owner.id);
  const ctx = { params: Promise.resolve({ slug: site.slug }) };
  const request = (method = "GET", body?: unknown, credential = cookie) => new Request(`${origin}/api/sites/${site.slug}/main-sharing`,
    { method, headers: { origin, cookie: credential, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const put = await PUT(request("PUT", { action: "custom", policy: { audience: "passcode", comments: true } }), ctx);
  expect(put.status, "fixture: the manager enables a passcode").toBe(200);
  const code = (await put.json()).passcode as string;
  expect(code).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
  const unlock = (passcode: string) => POST(request("POST", { passcode }, ""), ctx);
  const manager = () => GET(request(), ctx);
  return { site, code, unlock, manager };
}

/** Every unkeyed digest encoding of the code a stored verifier could plausibly take. */
function fastDigests(code: string) {
  const out = new Set<string>();
  for (const input of new Set([code, code.trim(), code.toUpperCase(), code.toLowerCase()]))
    for (const algorithm of ["md5", "sha1", "sha224", "sha256", "sha384", "sha512", "sha512-256", "sha3-256", "sha3-512"]) {
      const digest = createHash(algorithm).update(input).digest();
      for (const s of [digest.toString("hex"), digest.toString("hex").toUpperCase(), digest.toString("base64"), digest.toString("base64url")]) out.add(s);
    }
  return out;
}
/** Text of every value in every table of the store, for offline-verifier and plaintext scans. */
async function storeValues(dialect: Dialect) {
  const tables = dialect === "sqlite"
    ? (await rbacQuery("SELECT name FROM sqlite_master WHERE type='table'")).map(r => String(r.name))
    : (await rbacQuery("SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema() AND table_type='BASE TABLE'")).map(r => String(r.name));
  const values: Array<{ table: string; column: string; value: string }> = [];
  for (const table of tables)
    for (const row of await rbacQuery(`SELECT * FROM "${table}"`))
      for (const [column, value] of Object.entries(row))
        if (value !== null && value !== undefined) values.push({ table, column, value: Buffer.isBuffer(value) ? value.toString("hex") : String(value) });
  return { tables, values };
}
function offlineVerifiers(values: Array<{ table: string; column: string; value: string }>, code: string) {
  const digests = fastDigests(code);
  return values.filter(v => [...digests].some(d => v.value.includes(d)) || v.value === code).map(v => `${v.table}.${v.column}`);
}
/** The current release's stored-verifier column, if it still exists. */
async function verifierColumn(dialect: Dialect) {
  const columns = dialect === "sqlite"
    ? (await rbacQuery("SELECT name FROM pragma_table_info('main_link_passcodes')")).map(r => String(r.name))
    : (await rbacQuery("SELECT column_name AS name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes'")).map(r => String(r.name));
  return columns.includes("passcode_hash") ? "passcode_hash" : null;
}

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgBaseUrl)(`${dialect}: protected v2 passcode storage`, () => {
    it("control: the store scan finds a fast digest when one is planted (detector works)", async () => {
      await useDisposable(dialect);
      const f = await passcodeSite();
      await rbacQuery("CREATE TABLE v2s_planted (v TEXT)");
      await rbacQuery("INSERT INTO v2s_planted(v) VALUES($1)", [createHash("sha1").update(f.code).digest("base64url")]);
      const { tables, values } = await storeValues(dialect);
      expect(tables).toContain("main_link_passcodes");
      expect(offlineVerifiers(values, f.code)).toContain("v2s_planted.v");
      await rbacQuery("DROP TABLE v2s_planted");
    });

    it("a newly created passcode leaves no unkeyed digest or plaintext of the code anywhere in the store", async () => {
      await useDisposable(dialect);
      const f = await passcodeSite();
      const { values } = await storeValues(dialect);
      expect(offlineVerifiers(values, f.code), "columns holding an offline verifier for the code").toEqual([]);
    });

    it("a passcode converted by the upgrade leaves no unkeyed digest or plaintext of the code anywhere in the store", async () => {
      await useDisposable(dialect);
      const f = await passcodeSite();
      // Synthetic previous-release at-rest form: the same code sealed under a fresh random stand-in
      // for the stored key, plus that stand-in in the stored-key table; markers back to 0024.
      const [row] = await rbacQuery("SELECT id FROM main_link_passcodes WHERE site_id=$1", [f.site.id]);
      const standIn = randomBytes(32), nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", standIn, nonce);
      cipher.setAAD(Buffer.from(`main-passcode-v1|${f.site.id}|${row.id}`));
      const body = Buffer.concat([cipher.update(f.code), cipher.final()]);
      await rbacQuery("UPDATE main_link_passcodes SET ciphertext=$1 WHERE site_id=$2", [Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url"), f.site.id]);
      await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
      await rbacQuery("DELETE FROM main_passcode_secret");
      await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1)", [standIn.toString("hex")]);
      await rbacQuery("DELETE FROM schema_migrations WHERE id>'0024-main-passcodes'");
      await closeDbForTests();
      await rbacQuery("SELECT 1 AS ok"); // restart: the upgrade runs
      expect((await rbacQuery("SELECT id FROM schema_migrations WHERE id='0025-main-passcode-recovery-key'")).length, "control: the upgrade completed").toBe(1);
      expect((await (await f.manager()).json()).passcode, "control: the converted code is recoverable").toBe(f.code);
      const { values } = await storeValues(dialect);
      expect(offlineVerifiers(values, f.code), "columns holding an offline verifier for the converted code").toEqual([]);
    });

    it("normal admission does not depend on a stored verifier: inert junk in it changes nothing", async () => {
      await useDisposable(dialect);
      const f = await passcodeSite();
      const column = await verifierColumn(dialect);
      if (column) await rbacQuery(`UPDATE main_link_passcodes SET ${column}=$1 WHERE site_id=$2`, [randomBytes(32).toString("hex"), f.site.id]);
      const right = await f.unlock(f.code);
      expect(right.status, "the right code still admits").toBe(200);
      expect(right.headers.get("set-cookie")).toBeTruthy();
      expect((await f.unlock(f.code === "222222" ? "333333" : "222222")).status, "a wrong code is still refused").toBe(403);
    });

    it("normal admission depends on the external recovery key: a different key refuses the right code without a cookie", async () => {
      await useDisposable(dialect);
      const f = await passcodeSite();
      const recovery = process.env.ARTIFACT_PASSCODE_RECOVERY_KEY!;
      vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", synthetic());
      const refused = await f.unlock(f.code);
      expect(refused.status, "safe failure under a different recovery key").not.toBe(200);
      expect(refused.headers.get("set-cookie"), "no admission cookie issued").toBeNull();
      vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", recovery);
      expect((await f.unlock(f.code)).status, "control: the right recovery key admits again").toBe(200);
    });

    it("unlock compares in constant time and never compares an unkeyed digest of the submitted code", async () => {
      await useDisposable(dialect);
      const f = await passcodeSite();
      compared.calls.length = 0; compared.recording = true;
      const right = await f.unlock(f.code);
      compared.recording = false;
      expect(right.status).toBe(200);
      expect(compared.calls.length, "a constant-time comparison took place").toBeGreaterThan(0);
      const digests = fastDigests(f.code);
      const digestComparisons = compared.calls.filter(([a, b]) => [a, b].some(x => digests.has(x.toString("utf8")) || digests.has(x.toString("hex"))));
      expect(digestComparisons.length, "comparisons of an unkeyed digest of the code").toBe(0);
    });
  });
}

describe("static: the unlock path (inert source inspection)", () => {
  it("the unlock route does not verify against a stored digest", () => {
    const source = readFileSync("src/app/api/sites/[slug]/main-sharing/unlock/route.ts", "utf8");
    expect(/hashPasscode\s*\(/.test(source), "unlock route calls hashPasscode()").toBe(false);
    expect(/passcode_hash/.test(source), "unlock route reads passcode_hash").toBe(false);
  });
});
