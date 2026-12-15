// CodeQL #12, CRED3 RED (verdict 7715917828): the recovery-key upgrade must not record success while
// an unreadable saved passcode remains, even when the previous release's key table is absent.
//
// Migration 0025 decides whether to validate rows by looking for `main_passcode_secret`. A store
// whose key table is missing (lost metadata) while saved passcodes and the previous verifier column
// still exist is not a legitimately empty store: an unreadable row there must stop the upgrade
// atomically, keeping the row bytes, the verifier column and the unrecorded marker.
//
// Controls distinguish missing metadata from legitimate state, also with the key table absent:
//  - an empty store (no saved passcodes) completes and retires the verifier column;
//  - a saved passcode already protected by the configured recovery key completes, unchanged.
//
// Fixture: plain store setup only. The site comes from createSite; the saved passcode row is written
// by the application's own syncMainPasscode, then (for the unreadable case) its ciphertext is
// replaced with random bytes of the same length. The verifier column is re-added holding an inert
// random marker (not derived from any code). The upgrade runs only through the application's
// migration entry (first store use). No request is made, no admission, no credential is fabricated,
// no previous release is run. Real SQLite, and real disposable PostgreSQL when ARTIFACT_DATABASE_URL
// is set (own schema).
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { syncMainPasscode } from "@/lib/main-passcode";

const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL?.startsWith("postgres") ? process.env.ARTIFACT_DATABASE_URL : undefined;
const MIGRATION = "0025-main-passcode-recovery-key";
type Dialect = "sqlite" | "postgres";
type Row = Record<string, unknown>;
type Raw = (sql: string, params?: unknown[]) => Promise<Row[]>;
type Kind = "unreadable" | "empty" | "readable";

/** Reads the store directly, without starting the application (so no migration runs). */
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

async function scenario(dialect: Dialect, kind: Kind) {
  const cleanups: Array<() => Promise<void>> = [];
  let raw: Raw;
  await closeDbForTests();
  if (dialect === "postgres") {
    const schema = `mkt_${randomUUID().replaceAll("-", "")}`;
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
    const dir = `.data/mkt-${randomUUID()}`;
    cleanups.push(async () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the file */ } });
    raw = rawSqlite(dir);
    vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
    vi.stubEnv("ARTIFACT_DATA_DIR", dir);
  }
  vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", randomBytes(32).toString("hex"));
  vi.stubEnv("ARTIFACT_PASSCODE_COOKIE_KEY", randomBytes(32).toString("hex"));
  vi.stubEnv("ARTIFACT_MODERATION", "off");

  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
  if (kind !== "empty") await syncMainPasscode(rbacQuery, site.id, true);
  if (kind === "unreadable") {
    const [row] = await rbacQuery("SELECT ciphertext FROM main_link_passcodes WHERE site_id=$1", [site.id]);
    const length = Buffer.from(String(row.ciphertext), "base64url").length;
    await rbacQuery("UPDATE main_link_passcodes SET ciphertext=$1 WHERE site_id=$2", [randomBytes(length).toString("base64url"), site.id]);
  }
  // Previous-release schema shape without its key table: the verifier column is back (inert marker
  // per row), the key table stays absent, and the upgrade is no longer recorded.
  await rbacQuery("ALTER TABLE main_link_passcodes ADD COLUMN passcode_hash TEXT");
  await rbacQuery("UPDATE main_link_passcodes SET passcode_hash=$1", [randomBytes(32).toString("hex")]);
  await rbacQuery("DROP TABLE IF EXISTS main_passcode_secret");
  await rbacQuery("DELETE FROM schema_migrations WHERE id>'0024-main-passcodes'");
  await closeDbForTests(); // from here on, state is read without starting the application

  const read = async () => ({
    rows: await raw("SELECT * FROM main_link_passcodes ORDER BY site_id"),
    verifierColumn: dialect === "sqlite"
      ? (await raw("SELECT name FROM pragma_table_info('main_link_passcodes') WHERE name='passcode_hash'")).length > 0
      : (await raw("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes' AND column_name='passcode_hash'")).length > 0,
    keyTable: dialect === "sqlite"
      ? (await raw("SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'")).length > 0
      : Boolean((await raw("SELECT to_regclass('main_passcode_secret') IS NOT NULL AS p"))[0].p),
    recorded: (await raw("SELECT id FROM schema_migrations WHERE id=$1", [MIGRATION])).length === 1,
  });
  const before = await read();
  expect(before.keyTable, "control: the previous key table is absent").toBe(false);
  expect(before.verifierColumn, "control: the previous verifier column is present").toBe(true);
  expect(before.recorded, "control: the upgrade is not recorded").toBe(false);
  expect(before.rows.length, "control: saved passcode rows").toBe(kind === "empty" ? 0 : 1);

  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const outcome = await rbacQuery("SELECT 1 AS ok").then(() => "started", (e: Error) => `rejected: ${e.message.slice(0, 120)}`);
  const logged = [...error.mock.calls, ...warn.mock.calls].map(c => c.map(String).join(" ")).filter(l => l.includes(MIGRATION));
  error.mockRestore(); warn.mockRestore();
  await closeDbForTests();
  console.info(`[missing-key-table] ${dialect} ${kind}: first start ${outcome}; 0025 log lines: ${logged.length}`);
  const after = await read();
  return { siteId: site.id, before, after, outcome, logged, cleanups };
}

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgBaseUrl)(`${dialect}: upgrade with the previous key table absent`, () => {
    describe("an unreadable saved passcode remains", () => {
      let s: Awaited<ReturnType<typeof scenario>>;
      beforeAll(async () => { s = await scenario(dialect, "unreadable"); });
      afterAll(async () => { await closeDbForTests(); vi.unstubAllEnvs(); for (const c of (s?.cleanups ?? []).reverse()) await c(); });

      it("the start fails instead of completing", () => {
        expect(s.outcome.startsWith("rejected"), `first start: ${s.outcome}`).toBe(true);
      });
      it("the upgrade is not recorded", () => {
        expect(s.after.recorded).toBe(false);
      });
      it("the saved row is kept byte for byte, verifier marker included", () => {
        expect(s.after.rows).toEqual(s.before.rows);
      });
      it("the previous verifier column is kept (the schema is unchanged)", () => {
        expect(s.after.verifierColumn).toBe(true);
        expect(s.after.keyTable).toBe(false);
      });
      it("a diagnostic names the upgrade and the affected site, not codes or keys", () => {
        const line = s.logged.join("\n");
        expect(line.includes(MIGRATION) && line.includes(s.siteId)).toBe(true);
      });
    });

    describe("controls", () => {
      afterEach(async () => { await closeDbForTests(); vi.unstubAllEnvs(); });
      it("control: an empty store (no saved passcodes) completes and retires the verifier column", async () => {
        const s = await scenario(dialect, "empty");
        try {
          expect(s.outcome).toBe("started");
          expect([s.after.recorded, s.after.verifierColumn, s.after.rows.length]).toEqual([true, false, 0]);
        } finally { await closeDbForTests(); for (const c of s.cleanups.reverse()) await c(); }
      });
      it("control: a saved passcode already under the recovery key completes, row identity and ciphertext unchanged", async () => {
        const s = await scenario(dialect, "readable");
        try {
          expect(s.outcome).toBe("started");
          expect([s.after.recorded, s.after.verifierColumn]).toEqual([true, false]);
          const pick = (r: Row[]) => r.map(x => [x.site_id, x.id, x.ciphertext]);
          expect(pick(s.after.rows)).toEqual(pick(s.before.rows));
        } finally { await closeDbForTests(); for (const c of s.cleanups.reverse()) await c(); }
      });
    });
  });
}
