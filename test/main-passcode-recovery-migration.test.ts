// CodeQL #12, RED2: restartable migration of main-link passcode recovery data.
//
// Starting point: a database last migrated by the shipped release (numbered migrations up to
// 0024-main-passcodes), whose main-link passcodes are encrypted under the key that release
// generated and stored in `main_passcode_secret`. After upgrading, a restart must:
//   - re-protect every saved passcode under the operator's recovery key
//     (ARTIFACT_PASSCODE_RECOVERY_KEY) and never under the cookie-signing key;
//   - keep each row's identifiers (site_id, id) and passcode hash, so existing links and codes
//     keep working and managers can still view the code through the permission-gated API;
//   - retire the stored legacy key once nothing depends on it, with no runtime fallback to it;
//   - be restartable: a missing recovery key or an interrupted run loses nothing, and a later
//     start completes; repeat starts after completion change nothing.
//
// Runs on a disposable SQLite file per case. The PostgreSQL cases run only when
// ARTIFACT_DATABASE_URL names a disposable server (each case uses its own schema); without one they
// are skipped, which is an environment gap, not a result.
//
// All data is generated per run: keys are random bytes, passcodes come from the product's own
// generator. No admission cookie is created or altered; route handlers run in-process against the
// disposable store only.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { createPasscode, hashPasscode } from "@/lib/share";
import { managedMainPasscode } from "@/lib/main-passcode";
import { GET, PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { POST } from "@/app/api/sites/[slug]/main-sharing/unlock/route";

type Dialect = "sqlite" | "postgres";
const origin = "https://passcode-migration.test";
const RECOVERY = "ARTIFACT_PASSCODE_RECOVERY_KEY";
const COOKIE = "ARTIFACT_PASSCODE_COOKIE_KEY";
const LAST_SHIPPED_MIGRATION = "0024-main-passcodes";
const INTERRUPTION = "red2 synthetic interruption";
const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL;
const synthetic = () => randomBytes(32).toString("hex");
const lit = (value: string) => `'${value.replaceAll("'", "''")}'`;

// ---- disposable database per case ---------------------------------------------------------

type Env = { dialect: Dialect; raw<T = Record<string, unknown>>(sql: string): Promise<T[]>; dispose(): Promise<void> };
let env: Env | null = null;

async function openDisposable(dialect: Dialect): Promise<Env> {
  await closeDbForTests();
  if (dialect === "sqlite") {
    const dir = path.join(process.cwd(), ".data", `red2-${randomUUID()}`);
    vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
    vi.stubEnv("ARTIFACT_DATA_DIR", dir);
    const file = path.join(dir, "sites.sqlite");
    return {
      dialect,
      async raw<T>(sql: string) {
        const db = new DatabaseSync(file);
        try {
          if (/^\s*select/i.test(sql)) return db.prepare(sql).all() as T[];
          db.exec(sql);
          return [];
        } finally { db.close(); }
      },
      async dispose() { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the file briefly */ } },
    };
  }
  const schema = `red2_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const isolated = new URL(pgBaseUrl!);
  isolated.searchParams.set("options", `-c search_path=${schema}`);
  const pool = new pg.Pool({ connectionString: isolated.toString(), max: 1 });
  vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
  vi.stubEnv("ARTIFACT_DATABASE_URL", isolated.toString());
  return {
    dialect,
    async raw<T>(sql: string) { return (await pool.query(sql)).rows as T[]; },
    async dispose() {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    },
  };
}

afterEach(async () => {
  await closeDbForTests();
  vi.unstubAllEnvs();
  if (env) { await env.dispose(); env = null; }
});

function setKeys(recovery: string, cookie: string) {
  vi.stubEnv(RECOVERY, recovery);
  vi.stubEnv(COOKIE, cookie);
}

/** A process restart: drop the open store; the next call opens it and runs every pending migration. */
async function restart() {
  await closeDbForTests();
  await rbacQuery("SELECT 1 AS ok");
}

// ---- legacy fixture ------------------------------------------------------------------------

/** The shipped release's storage format: AES-256-GCM, nonce|tag|ciphertext, AAD bound to site and row. */
function legacyEncrypt(legacyKey: Buffer, siteId: string, id: string, code: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", legacyKey, nonce);
  cipher.setAAD(Buffer.from(`main-passcode-v1|${siteId}|${id}`));
  const body = Buffer.concat([cipher.update(code), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}
function legacyDecrypt(legacyKey: Buffer, siteId: string, id: string, ciphertext: string) {
  const bytes = Buffer.from(ciphertext, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", legacyKey, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(`main-passcode-v1|${siteId}|${id}`));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString();
}

type LegacySite = { siteId: string; slug: string; id: string; code: string; hash: string };

/**
 * Two passcode-protected sites, rewritten into the shipped release's at-rest state, with the
 * database's migration markers rolled back to that release.
 */
async function legacyDatabase(dialect: Dialect) {
  env = await openDisposable(dialect);
  const keys = { recovery: synthetic(), cookie: synthetic() };
  setKeys(keys.recovery, keys.cookie);
  vi.stubEnv("ARTIFACT_MODERATION", "off");
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const stranger = await upsertUser({ authProvider: "main-code", providerSubject: createId("stranger") });
  const ownerCookie = (await mintSession(new Request(origin), owner.id)).cookie;
  const strangerCookie = (await mintSession(new Request(origin), stranger.id)).cookie;
  const legacyKey = randomBytes(32);
  const sites: LegacySite[] = [];
  for (let i = 0; i < 2; i++) {
    const { site } = await createSite({ mode: "paste", html: `<h1>Protected ${i}</h1>` }, { ownerId: owner.id });
    const put = await PUT(new Request(`${origin}/api/sites/${site.slug}/main-sharing`, {
      method: "PUT",
      headers: { origin, cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ action: "custom", policy: { audience: "passcode", comments: true } }),
    }), { params: Promise.resolve({ slug: site.slug }) });
    expect(put.status, "fixture: enabling a passcode").toBe(200);
    await restoreLegacyVerifierColumn(dialect);
    const [row] = await rbacQuery("SELECT id FROM main_link_passcodes WHERE site_id=$1", [site.id]);
    const id = String(row.id), code = createPasscode(), hash = hashPasscode(code);
    const ciphertext = legacyEncrypt(legacyKey, site.id, id, code);
    expect(legacyDecrypt(legacyKey, site.id, id, ciphertext), "fixture: legacy round trip").toBe(code);
    await rbacQuery("UPDATE main_link_passcodes SET ciphertext=$1,passcode_hash=$2 WHERE site_id=$3", [ciphertext, hash, site.id]);
    sites.push({ siteId: site.id, slug: site.slug, id, code, hash });
  }
  // Exact DDL from the shipped 0024 migration, in case a newer start already removed the table.
  await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
  await rbacQuery("DELETE FROM main_passcode_secret");
  await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1)", [legacyKey.toString("hex")]);
  await rbacQuery("DELETE FROM schema_migrations WHERE id>$1", [LAST_SHIPPED_MIGRATION]);

  const request = (slug: string, method: string, credential: string, body?: unknown) => new Request(
    `${origin}/api/sites/${slug}/main-sharing${method === "POST" ? "/unlock" : ""}`,
    { method, headers: { origin, cookie: credential, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) },
  );
  const ctx = (slug: string) => ({ params: Promise.resolve({ slug }) });
  return {
    keys, legacyKey, sites,
    managerView: (s: LegacySite) => GET(request(s.slug, "GET", ownerCookie), ctx(s.slug)),
    strangerView: (s: LegacySite) => GET(request(s.slug, "GET", strangerCookie), ctx(s.slug)),
    anonymousView: (s: LegacySite) => GET(request(s.slug, "GET", ""), ctx(s.slug)),
    unlock: (s: LegacySite) => POST(request(s.slug, "POST", "", { passcode: s.code }), ctx(s.slug)),
  };
}

// CRED1 fixture change: release 0024 stored an unkeyed `passcode_hash` verifier, which the
// upgrade now retires (column dropped). The candidate's own first start already removes it, so the
// fixture re-adds it (nullable TEXT) to rebuild the previous release's physical schema before
// writing the legacy hash; the pre-upgrade state is therefore the same as before this change.
async function verifierColumnPresent(dialect: Dialect, query: (sql: string) => Promise<unknown[]> = sql => rbacQuery(sql)) {
  const sql = dialect === "sqlite"
    ? "SELECT name FROM pragma_table_info('main_link_passcodes') WHERE name='passcode_hash'"
    : "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes' AND column_name='passcode_hash'";
  return (await query(sql)).length > 0;
}
async function restoreLegacyVerifierColumn(dialect: Dialect) {
  if (!(await verifierColumnPresent(dialect))) await rbacQuery("ALTER TABLE main_link_passcodes ADD COLUMN passcode_hash TEXT");
}
/** Link identity: what visitors' addresses and managers' records refer to. */
async function identifiers() {
  return rbacQuery("SELECT site_id,id FROM main_link_passcodes ORDER BY site_id");
}
async function storedRecoveryRows() {
  return rbacQuery("SELECT site_id,id,ciphertext FROM main_link_passcodes ORDER BY site_id");
}
/** Every column of every row, read without starting the application (works after a failed start). */
async function allRowsRaw() {
  return env!.raw("SELECT * FROM main_link_passcodes ORDER BY site_id");
}
/** Rows of the legacy key table; a dropped table counts as none. Uses the raw connection so it works after a failed start. */
async function legacyKeyRows(): Promise<number> {
  const sql = env!.dialect === "sqlite"
    ? "SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'"
    : "SELECT table_name AS name FROM information_schema.tables WHERE table_schema=current_schema() AND table_name='main_passcode_secret'";
  if (!(await env!.raw(sql)).length) return 0;
  return Number((await env!.raw<{ n: number }>("SELECT COUNT(*) AS n FROM main_passcode_secret"))[0].n);
}
async function markersAfterShipped(): Promise<string[]> {
  return (await env!.raw<{ id: string }>(`SELECT id FROM schema_migrations WHERE id>${lit(LAST_SHIPPED_MIGRATION)} ORDER BY id`)).map(r => r.id);
}
async function installInterruption(siteId: string) {
  if (env!.dialect === "sqlite") {
    for (const op of ["UPDATE", "DELETE"])
      await env!.raw(`CREATE TRIGGER red2_interrupt_${op.toLowerCase()} BEFORE ${op} ON main_link_passcodes WHEN OLD.site_id=${lit(siteId)} BEGIN SELECT RAISE(ABORT, ${lit(INTERRUPTION)}); END`);
  } else {
    await env!.raw(`CREATE FUNCTION red2_interrupt() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION ${lit(INTERRUPTION)}; END $f$`);
    await env!.raw(`CREATE TRIGGER red2_interrupt BEFORE UPDATE OR DELETE ON main_link_passcodes FOR EACH ROW WHEN (OLD.site_id=${lit(siteId)}) EXECUTE FUNCTION red2_interrupt()`);
  }
}
async function removeInterruption() {
  if (env!.dialect === "sqlite") {
    await env!.raw("DROP TRIGGER IF EXISTS red2_interrupt_update");
    await env!.raw("DROP TRIGGER IF EXISTS red2_interrupt_delete");
  } else {
    await env!.raw("DROP TRIGGER IF EXISTS red2_interrupt ON main_link_passcodes");
    await env!.raw("DROP FUNCTION IF EXISTS red2_interrupt()");
  }
}

// ---- cases ---------------------------------------------------------------------------------

const dialects: Array<[Dialect, boolean]> = [["sqlite", false], ["postgres", !pgBaseUrl]];

describe.each(dialects)("%s: main passcode recovery-data migration", (dialect, skip) => {
  describe.skipIf(skip)("", () => {
    it("guard: legacy recovery data is not readable at runtime before the upgrade runs (no legacy fallback)", async () => {
      const db = await legacyDatabase(dialect);
      await expect(managedMainPasscode(db.sites[0].siteId)).rejects.toThrow();
    });

    it("migrates every saved passcode on restart, keeping link identifiers and retiring the unkeyed verifier", async () => {
      const db = await legacyDatabase(dialect);
      const before = await identifiers();
      expect(await verifierColumnPresent(dialect), "control: the previous release's verifier is present before the upgrade").toBe(true);
      await restart();
      expect(await identifiers()).toEqual(before);
      for (const s of db.sites) expect(await managedMainPasscode(s.siteId)).toBe(s.code);
      expect(await verifierColumnPresent(dialect), "the unkeyed verifier is retired on success").toBe(false);
    });

    it("retires the stored legacy key once migration completes", async () => {
      await legacyDatabase(dialect);
      await restart();
      expect(await legacyKeyRows()).toBe(0);
    });

    it("lets managers view existing codes after the upgrade", async () => {
      const db = await legacyDatabase(dialect);
      await restart();
      for (const s of db.sites) {
        const response = await db.managerView(s);
        expect(response.status).toBe(200);
        expect((await response.json()).passcode).toBe(s.code);
      }
    });

    it("guard: viewing a code stays limited to managers after the upgrade", async () => {
      const db = await legacyDatabase(dialect);
      await restart();
      for (const view of [db.strangerView, db.anonymousView]) {
        const response = await view(db.sites[0]);
        expect(response.status).toBe(403);
        expect(JSON.stringify(await response.json())).not.toContain(db.sites[0].code);
      }
    });

    it("guard: existing codes keep unlocking across the upgrade", async () => {
      const db = await legacyDatabase(dialect);
      await restart();
      for (const s of db.sites) expect((await db.unlock(s)).status).toBe(200);
    });

    it("protects migrated codes with the recovery key only, independent of the cookie key", async () => {
      const db = await legacyDatabase(dialect);
      await restart();
      setKeys(db.keys.recovery, synthetic());
      expect(await managedMainPasscode(db.sites[0].siteId)).toBe(db.sites[0].code);
      setKeys(synthetic(), db.keys.cookie);
      await expect(managedMainPasscode(db.sites[0].siteId)).rejects.toThrow();
    });

    it("is stable across repeat restarts after completing", async () => {
      const db = await legacyDatabase(dialect);
      await restart();
      for (const s of db.sites) expect(await managedMainPasscode(s.siteId)).toBe(s.code);
      const rows = await storedRecoveryRows();
      const markers = await markersAfterShipped();
      for (let i = 0; i < 2; i++) {
        await restart();
        expect(await storedRecoveryRows()).toEqual(rows);
        expect(await markersAfterShipped()).toEqual(markers);
      }
      for (const s of db.sites) expect(await managedMainPasscode(s.siteId)).toBe(s.code);
    });

    it("loses nothing when started without the recovery key, and completes on a later start with it", async () => {
      const db = await legacyDatabase(dialect);
      const before = await identifiers();
      await closeDbForTests();
      const rowsBefore = await allRowsRaw();
      vi.stubEnv(RECOVERY, "");
      await rbacQuery("SELECT 1 AS ok").catch(() => undefined); // refusing to start is acceptable
      await closeDbForTests();
      expect(await legacyKeyRows(), "legacy key must survive a start that could not migrate").toBe(1);
      expect(await allRowsRaw(), "every row, verifier included, is unchanged").toEqual(rowsBefore);
      setKeys(db.keys.recovery, db.keys.cookie);
      await restart();
      expect(await identifiers()).toEqual(before);
      for (const s of db.sites) expect(await managedMainPasscode(s.siteId)).toBe(s.code);
      expect(await legacyKeyRows()).toBe(0);
      expect(await verifierColumnPresent(dialect), "the unkeyed verifier is retired on success").toBe(false);
    });

    it("harness: the synthetic interruption fires on an in-place rewrite and is removable", async () => {
      const db = await legacyDatabase(dialect);
      await installInterruption(db.sites[1].siteId);
      await expect(rbacQuery("UPDATE main_link_passcodes SET ciphertext=ciphertext WHERE site_id=$1", [db.sites[1].siteId])).rejects.toThrow(INTERRUPTION);
      await expect(rbacQuery("UPDATE main_link_passcodes SET ciphertext=ciphertext WHERE site_id=$1", [db.sites[0].siteId])).resolves.toBeDefined();
      await removeInterruption();
      await expect(rbacQuery("UPDATE main_link_passcodes SET ciphertext=ciphertext WHERE site_id=$1", [db.sites[1].siteId])).resolves.toBeDefined();
    });

    it("keeps the legacy key through an interrupted run and completes on retry", async () => {
      const db = await legacyDatabase(dialect);
      const before = await identifiers();
      await installInterruption(db.sites[1].siteId);
      await closeDbForTests();
      const rowsBefore = await allRowsRaw();
      // The interruption is reachable only if the upgrade rewrites or removes the row in place.
      await expect(rbacQuery("SELECT 1 AS ok")).rejects.toThrow(INTERRUPTION);
      await closeDbForTests();
      expect(await legacyKeyRows(), "legacy key must survive until every row is migrated").toBe(1);
      expect(await markersAfterShipped(), "an interrupted run records no migration").toEqual([]);
      expect(await allRowsRaw(), "every row, verifier included, is unchanged").toEqual(rowsBefore);
      await removeInterruption();
      await restart();
      expect(await identifiers()).toEqual(before);
      for (const s of db.sites) expect(await managedMainPasscode(s.siteId)).toBe(s.code);
      expect(await legacyKeyRows()).toBe(0);
      expect(await verifierColumnPresent(dialect), "the unkeyed verifier is retired on success").toBe(false);
    });
  });
});
