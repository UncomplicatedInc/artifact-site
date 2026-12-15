// CodeQL #12, corrective RED (Security-Review #4 verdict 7715917828), part 2.
//
// An unreadable legacy row must make the recovery-key upgrade roll back atomically: every record
// and the old stored key are retained, nothing is half-converted, and the upgrade is not recorded
// as done. After the input is repaired, a later start must complete the upgrade.
//
// Scenario per dialect (real SQLite, and real disposable PostgreSQL when ARTIFACT_DATABASE_URL is
// set): three passcode sites in the previous release's at-rest form under a fresh random stand-in
// for its stored key; the middle row (by site_id, the order the upgrade walks) is corrupted with
// random bytes of the same length, so rows before and after it are convertible. One start runs the
// upgrade; each postcondition is then asserted on its own. The repair rewrites the corrupted row in
// the same at-rest form with its own code, and a second start must complete. A control runs the
// same scenario without corruption.
//
// Synthetic only: corrupted synthetic data, random keys, codes this test receives from the
// candidate; no credential is signed, forged or replayed and no previous release is run.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { PUT } from "@/app/api/sites/[slug]/main-sharing/route";

const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL?.startsWith("postgres") ? process.env.ARTIFACT_DATABASE_URL : undefined;
const origin = "https://passcode-rollback.test";
const MIGRATION = "0025-main-passcode-recovery-key";
type Dialect = "sqlite" | "postgres";
type Row = Record<string, unknown>;
type Raw = (sql: string, params?: unknown[]) => Promise<Row[]>;
/** Reads and writes the store directly, without starting the application (no migration run). */
function rawSqlite(dir: string): Raw {
  return async (sql, params = []) => {
    const db = new DatabaseSync(path.join(dir, "sites.sqlite"));
    try {
      const statement = db.prepare(sql.replace(/\$\d+/g, "?"));
      if (/^\s*select/i.test(sql)) return statement.all(...(params as never[])) as Row[];
      statement.run(...(params as never[])); return [];
    } finally { db.close(); }
  };
}

function seal(key: Buffer, siteId: string, id: string, code: string) {
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(`main-passcode-v1|${siteId}|${id}`));
  const body = Buffer.concat([cipher.update(code), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}
function opens(key: Buffer, siteId: string, id: string, ciphertext: string) {
  try {
    const bytes = Buffer.from(ciphertext, "base64url");
    const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`main-passcode-v1|${siteId}|${id}`));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
  } catch { return null; }
}

async function scenario(dialect: Dialect, corrupt: boolean) {
  const cleanups: Array<() => Promise<void>> = [];
  let raw: Raw;
  await closeDbForTests();
  if (dialect === "postgres") {
    const schema = `unr_${randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    cleanups.push(async () => { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
    const url = new URL(pgBaseUrl!); url.searchParams.set("options", `-c search_path=${schema}`);
    const pool = new pg.Pool({ connectionString: url.toString(), max: 1 });
    cleanups.push(async () => { await pool.end(); });
    raw = async (sql, params = []) => (await pool.query(sql, params)).rows as Row[];
    vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
    vi.stubEnv("ARTIFACT_DATABASE_URL", url.toString());
  } else {
    const dir = `.data/unr-${randomUUID()}`;
    cleanups.push(async () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the file */ } });
    raw = rawSqlite(dir);
    vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
    vi.stubEnv("ARTIFACT_DATA_DIR", dir);
  }
  const recovery = randomBytes(32);
  vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", recovery.toString("hex"));
  vi.stubEnv("ARTIFACT_PASSCODE_COOKIE_KEY", randomBytes(32).toString("hex"));
  vi.stubEnv("ARTIFACT_MODERATION", "off");

  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const { cookie } = await mintSession(new Request(origin), owner.id);
  const sites: Array<{ siteId: string; id: string; code: string }> = [];
  for (let i = 0; i < 3; i++) {
    const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
    const put = await PUT(new Request(`${origin}/api/sites/${site.slug}/main-sharing`, { method: "PUT", headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ action: "custom", policy: { audience: "passcode", comments: true } }) }), { params: Promise.resolve({ slug: site.slug }) });
    expect(put.status, "fixture: enabling a passcode").toBe(200);
    const code = (await put.json()).passcode as string;
    const [row] = await rbacQuery("SELECT id FROM main_link_passcodes WHERE site_id=$1", [site.id]);
    sites.push({ siteId: site.id, id: String(row.id), code });
  }
  sites.sort((a, b) => (a.siteId < b.siteId ? -1 : a.siteId > b.siteId ? 1 : 0));
  const standIn = randomBytes(32);
  for (const s of sites) await rbacQuery("UPDATE main_link_passcodes SET ciphertext=$1 WHERE site_id=$2", [seal(standIn, s.siteId, s.id, s.code), s.siteId]);
  const bad = sites[1];
  if (corrupt) {
    const length = Buffer.from(String((await rbacQuery("SELECT ciphertext FROM main_link_passcodes WHERE site_id=$1", [bad.siteId]))[0].ciphertext), "base64url").length;
    await rbacQuery("UPDATE main_link_passcodes SET ciphertext=$1 WHERE site_id=$2", [randomBytes(length).toString("base64url"), bad.siteId]);
  }
  await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
  await rbacQuery("DELETE FROM main_passcode_secret");
  await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1)", [standIn.toString("hex")]);
  await rbacQuery("DELETE FROM schema_migrations WHERE id>'0024-main-passcodes'");

  await closeDbForTests(); // from here on, state is read without starting the application
  const read = async () => ({
    rows: await raw("SELECT * FROM main_link_passcodes ORDER BY site_id"),
    storedKey: await storedKey(dialect, raw),
    recorded: (await raw("SELECT id FROM schema_migrations WHERE id=$1", [MIGRATION])).length === 1,
  });
  const before = await read();
  expect(before.storedKey === standIn.toString("hex"), "control: pre-upgrade stored key present").toBe(true);
  expect(before.recorded, "control: upgrade not yet recorded").toBe(false);
  if (corrupt) expect(opens(standIn, bad.siteId, bad.id, String(before.rows[1].ciphertext)) === null, "control: the corrupted row is unreadable").toBe(true);
  for (const [i, s] of sites.entries()) if (!corrupt || i !== 1) expect(opens(standIn, s.siteId, s.id, String(before.rows[i].ciphertext)) === s.code, "control: other rows are readable legacy rows").toBe(true);

  const start = async () => { const r = await rbacQuery("SELECT 1 AS ok").then(() => "started", (e: Error) => `rejected: ${e.message}`); await closeDbForTests(); return r; };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const outcome = await start();
  const warnings = warn.mock.calls.map(c => c.map(String).join(" ")).filter(l => l.includes(MIGRATION));
  warn.mockRestore();
  console.info(`[unreadable-rollback] ${dialect} corrupt=${corrupt} first start: ${outcome}; 0025 log lines: ${warnings.length}`);
  const after = await read();
  return { sites, bad, standIn, recovery, before, after, outcome, warnings, read, start, raw, cleanups };
}
async function storedKey(dialect: Dialect, raw: Raw): Promise<string | null> {
  const present = dialect === "sqlite"
    ? (await raw("SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'")).length > 0
    : Boolean((await raw("SELECT to_regclass('main_passcode_secret') IS NOT NULL AS p"))[0].p);
  if (!present) return null;
  const [row] = await raw("SELECT secret FROM main_passcode_secret WHERE id='active'");
  return row ? String(row.secret) : null;
}

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgBaseUrl)(`${dialect}: an unreadable legacy row rolls the upgrade back`, () => {
    let s: Awaited<ReturnType<typeof scenario>>;
    beforeAll(async () => { s = await scenario(dialect, true); }, 120_000);
    afterAll(async () => { await closeDbForTests(); vi.unstubAllEnvs(); for (const c of s?.cleanups.reverse() ?? []) await c(); });

    it("retains every passcode record byte-for-byte", () => {
      expect(JSON.stringify(s.after.rows) === JSON.stringify(s.before.rows), "all records identical to the pre-upgrade state").toBe(true);
    });
    it("leaves no row half-converted: rows before and after the unreadable one are still in legacy form", () => {
      for (const i of [0, 2]) {
        const row = s.after.rows[i];
        expect(opens(s.recovery, s.sites[i].siteId, s.sites[i].id, String(row.ciphertext)) === null, `row ${i} not under the recovery key`).toBe(true);
        expect(opens(s.standIn, s.sites[i].siteId, s.sites[i].id, String(row.ciphertext)) === s.sites[i].code, `row ${i} still opens under the old key`).toBe(true);
      }
    });
    it("retains the old stored key", () => {
      expect(s.after.storedKey === s.standIn.toString("hex"), "the stored key is still the old one").toBe(true);
    });
    it("does not record the upgrade as done", () => {
      expect(s.after.recorded).toBe(false);
    });
    it("reports the failure without revealing secrets", () => {
      const text = `${s.outcome} ${s.warnings.join(" ")}`;
      expect(s.outcome === "started" ? s.warnings.length : 1, "a failed upgrade is reported (error or log line)").toBeGreaterThan(0);
      for (const secret of [s.standIn.toString("hex"), s.recovery.toString("hex"), ...s.sites.map(x => x.code)]) expect(text).not.toContain(secret);
    });
    it("completes on a later start once the unreadable row is repaired", async () => {
      await s.raw("UPDATE main_link_passcodes SET ciphertext=$1 WHERE site_id=$2", [seal(s.standIn, s.bad.siteId, s.bad.id, s.bad.code), s.bad.siteId]);
      expect(await s.start()).toBe("started");
      const done = await s.read();
      expect(done.recorded, "upgrade recorded").toBe(true);
      expect(done.storedKey === null, "old stored key retired").toBe(true);
      expect(done.rows.map(r => [r.site_id, r.id])).toEqual(s.before.rows.map(r => [r.site_id, r.id]));
      for (const [i, x] of s.sites.entries()) expect(opens(s.recovery, x.siteId, x.id, String(done.rows[i].ciphertext)) === x.code, `row ${i} under the recovery key`).toBe(true);
    });
  });

  describe.skipIf(dialect === "postgres" && !pgBaseUrl)(`${dialect}: control without corruption`, () => {
    it("the same scenario completes on the first start", async () => {
      const s = await scenario(dialect, false);
      try {
        expect(s.outcome).toBe("started");
        expect(s.after.recorded).toBe(true);
        expect(s.after.storedKey === null, "old stored key retired").toBe(true);
        for (const [i, x] of s.sites.entries()) expect(opens(s.recovery, x.siteId, x.id, String(s.after.rows[i].ciphertext)) === x.code, `row ${i} under the recovery key`).toBe(true);
      } finally { await closeDbForTests(); vi.unstubAllEnvs(); for (const c of s.cleanups.reverse()) await c(); }
    });
  });
}
