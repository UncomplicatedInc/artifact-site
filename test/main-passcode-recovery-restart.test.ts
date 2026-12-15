// CodeQL #12, RED5: restartability and backup/restore of the passcode recovery-key migration.
//
// Complements test/main-passcode-recovery-migration.test.ts (RED2) with:
//   - a partially completed pre-state (some rows already under the recovery key, some legacy);
//   - interruption after some rows were converted inside the migration transaction, then restart:
//       SQLite: a trigger aborts the last row's rewrite; and, separately, a writer process killed
//               mid-transaction (a stand-in: no TypeScript runner exists to kill the migration itself);
//       PostgreSQL: the migration blocks on a row lock held by this test, and the server terminates
//               exactly that backend (identified through pg_blocking_pids);
//   - backup/restore rehearsals with the database's own tools (node:sqlite backup(); pg_dump -Fc and
//     pg_restore, the format `make backup` uses) of a migrated snapshot and of a pre-upgrade snapshot;
//   - a static precondition for rollback: the previous release's only key source is absent from a
//     migrated or restored database. This is not a rollback rehearsal.
//
// Disposable state only: a SQLite data directory per case; a PostgreSQL schema (and, for restores,
// a database) per case, created and dropped by the case. PostgreSQL cases need
// ARTIFACT_DATABASE_URL; backup/restore cases also need RED5_PG_CONTAINER (the disposable
// container that provides pg_dump/pg_restore). Without them those cases are skipped: an environment
// gap, not a result. Keys and passcodes are random per run; no admission cookie is created except
// by the product's own unlock route, and none is captured or replayed.
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { createPasscode, hashPasscode } from "@/lib/share";
import { managedMainPasscode } from "@/lib/main-passcode";
import { GET, PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { POST } from "@/app/api/sites/[slug]/main-sharing/unlock/route";
import { PREVIOUS_FACTS } from "./fixtures/previous-release-passcode";

type Dialect = "sqlite" | "postgres";
const origin = "https://passcode-restart.test";
const RECOVERY = "ARTIFACT_PASSCODE_RECOVERY_KEY";
const COOKIE = "ARTIFACT_PASSCODE_COOKIE_KEY";
const MIGRATION = "0025-main-passcode-recovery-key";
const LAST_SHIPPED = "0024-main-passcodes";
const INTERRUPTION = "red5 synthetic interruption";
const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL;
const pgContainer = process.env.RED5_PG_CONTAINER;
const synthetic = () => randomBytes(32).toString("hex");
const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// ---- disposable databases -----------------------------------------------------------------

type Raw = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;
type Env = {
  dialect: Dialect;
  raw: Raw;
  /** SQLite: the data directory. PostgreSQL: the isolated connection URL. */
  location: string;
  schema?: string;
  database?: string;
  dispose(): Promise<void>;
};
const owned: Env[] = [];

function sqliteEnv(dir: string): Env {
  const file = path.join(dir, "sites.sqlite");
  return {
    dialect: "sqlite", location: dir,
    async raw<T>(sql: string, params: unknown[] = []) {
      const db = new DatabaseSync(file);
      try {
        if (/^\s*select/i.test(sql)) return db.prepare(sql).all(...(params as never[])) as T[];
        db.prepare(sql).run(...(params as never[]));
        return [];
      } finally { db.close(); }
    },
    async dispose() { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may hold the file */ } },
  };
}
function pgEnv(url: string, schema: string, database?: string): Env {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  return {
    dialect: "postgres", location: url, schema, database,
    async raw<T>(sql: string, params: unknown[] = []) { return (await pool.query(sql, params)).rows as T[]; },
    async dispose() {
      await pool.end();
      if (database) {
        pgTool("dropdb", ["-U", "t", "--force", "--if-exists", database]);
      } else {
        const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await admin.end();
      }
    },
  };
}
function pgTool(tool: string, args: string[], input?: Buffer): Buffer {
  return execFileSync("docker", ["exec", ...(input ? ["-i"] : []), pgContainer!, tool, ...args], { input, maxBuffer: 256 * 1024 * 1024 });
}
function isolatedUrl(database: string | null, schema: string) {
  const url = new URL(pgBaseUrl!);
  if (database) url.pathname = `/${database}`;
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}
/** Points the application at a database this case owns. */
function pointAppAt(env: Env) {
  if (env.dialect === "sqlite") {
    vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
    vi.stubEnv("ARTIFACT_DATA_DIR", env.location);
  } else {
    vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
    vi.stubEnv("ARTIFACT_DATABASE_URL", env.location);
  }
}
async function openDisposable(dialect: Dialect): Promise<Env> {
  await closeDbForTests();
  let env: Env;
  if (dialect === "sqlite") env = sqliteEnv(path.join(process.cwd(), ".data", `red5-${randomUUID()}`));
  else {
    const schema = `red5_${randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    env = pgEnv(isolatedUrl(null, schema), schema);
  }
  owned.push(env);
  pointAppAt(env);
  console.info(`[red5] owns ${dialect} ${env.schema ?? env.location}`);
  return env;
}

afterEach(async () => {
  await closeDbForTests();
  vi.unstubAllEnvs();
  for (const env of owned.splice(0).reverse()) await env.dispose();
});

function setKeys(recovery: string, cookie: string) { vi.stubEnv(RECOVERY, recovery); vi.stubEnv(COOKIE, cookie); }
async function restart() { await closeDbForTests(); await rbacQuery("SELECT 1 AS ok"); }

// ---- fixture ------------------------------------------------------------------------------

function legacyEncrypt(legacyKey: Buffer, siteId: string, id: string, code: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", legacyKey, nonce);
  cipher.setAAD(Buffer.from(`main-passcode-v1|${siteId}|${id}`));
  const body = Buffer.concat([cipher.update(code), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url");
}
type Saved = { siteId: string; slug: string; id: string; code: string; legacy: boolean };

/**
 * Sites with passcodes. `legacy[i]` rewrites site i into the previous release's at-rest form;
 * the others stay as written under the recovery key, as a deployment of the key change made them
 * before the migration existed. Markers are rolled back to the last shipped migration.
 */
async function preUpgradeDatabase(dialect: Dialect, legacy: boolean[]) {
  const env = await openDisposable(dialect);
  const keys = { recovery: synthetic(), cookie: synthetic() };
  setKeys(keys.recovery, keys.cookie);
  vi.stubEnv("ARTIFACT_MODERATION", "off");
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const stranger = await upsertUser({ authProvider: "main-code", providerSubject: createId("stranger") });
  const ownerCookie = (await mintSession(new Request(origin), owner.id)).cookie;
  const strangerCookie = (await mintSession(new Request(origin), stranger.id)).cookie;
  const legacyKey = randomBytes(32);
  const saved: Saved[] = [];
  for (const isLegacy of legacy) {
    const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
    const put = await PUT(new Request(`${origin}/api/sites/${site.slug}/main-sharing`, {
      method: "PUT", headers: { origin, cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ action: "custom", policy: { audience: "passcode", comments: true } }),
    }), { params: Promise.resolve({ slug: site.slug }) });
    expect(put.status, "fixture: enabling a passcode").toBe(200);
    let code = String((await put.json()).passcode);
    const id = String((await rbacQuery("SELECT id FROM main_link_passcodes WHERE site_id=$1", [site.id]))[0].id);
    if (isLegacy) {
      code = createPasscode();
      await rbacQuery("UPDATE main_link_passcodes SET ciphertext=$1 WHERE site_id=$2", [legacyEncrypt(legacyKey, site.id, id, code), site.id]);
    }
    // CRED1 fixture change: the previous release stored an unkeyed passcode_hash for every row; the
    // candidate's own start retires that column, so rebuild it (nullable TEXT) with each row's
    // previous-release value. The pre-upgrade state is therefore the same as before this change.
    if (!(await verifierColumnPresent(env.dialect, sql => rbacQuery(sql)))) await rbacQuery("ALTER TABLE main_link_passcodes ADD COLUMN passcode_hash TEXT");
    await rbacQuery("UPDATE main_link_passcodes SET passcode_hash=$1 WHERE site_id=$2", [hashPasscode(code), site.id]);
    saved.push({ siteId: site.id, slug: site.slug, id, code, legacy: isLegacy });
  }
  saved.sort((a, b) => (a.siteId < b.siteId ? -1 : 1)); // the migration's own order
  await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
  await rbacQuery("DELETE FROM main_passcode_secret");
  await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1)", [legacyKey.toString("hex")]);
  await rbacQuery("DELETE FROM schema_migrations WHERE id>$1", [LAST_SHIPPED]);
  const call = (s: Saved, method: string, credential: string, body?: unknown) => {
    const request = new Request(`${origin}/api/sites/${s.slug}/main-sharing${method === "POST" ? "/unlock" : ""}`,
      { method, headers: { origin, cookie: credential, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ctx = { params: Promise.resolve({ slug: s.slug }) };
    return method === "POST" ? POST(request, ctx) : GET(request, ctx);
  };
  return {
    env, keys, legacyKey, saved,
    managerView: (s: Saved) => call(s, "GET", ownerCookie),
    strangerView: (s: Saved) => call(s, "GET", strangerCookie),
    unlock: (s: Saved) => call(s, "POST", "", { passcode: s.code }),
  };
}

// Raw reads work even when the application cannot start. Every column, so failure paths prove the
// previous release's verifier column is untouched too.
async function rows(env: Env) {
  return env.raw<{ site_id: string; id: string; ciphertext: string; passcode_hash?: string }>(
    "SELECT * FROM main_link_passcodes ORDER BY site_id");
}
async function verifierColumnPresent(dialect: Dialect, query: (sql: string) => Promise<unknown[]>) {
  const sql = dialect === "sqlite"
    ? "SELECT name FROM pragma_table_info('main_link_passcodes') WHERE name='passcode_hash'"
    : "SELECT column_name FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes' AND column_name='passcode_hash'";
  return (await query(sql)).length > 0;
}
async function legacyKeyRows(env: Env): Promise<number> {
  const present = env.dialect === "sqlite"
    ? (await env.raw("SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'")).length > 0
    : (await env.raw<{ present: boolean }>("SELECT to_regclass('main_passcode_secret') IS NOT NULL AS present"))[0].present;
  return present ? Number((await env.raw<{ n: number }>("SELECT COUNT(*) AS n FROM main_passcode_secret"))[0].n) : 0;
}
async function migrationRecorded(env: Env) {
  return (await env.raw("SELECT id FROM schema_migrations WHERE id=" + lit(MIGRATION))).length === 1;
}
async function expectCompleted(db: Awaited<ReturnType<typeof preUpgradeDatabase>>, before: Awaited<ReturnType<typeof rows>>) {
  const after = await rows(db.env);
  expect(after.map(r => [r.site_id, r.id])).toEqual(before.map(r => [r.site_id, r.id]));
  expect(await verifierColumnPresent(db.env.dialect, sql => db.env.raw(sql)), "the unkeyed verifier is retired on success").toBe(false);
  for (const s of db.saved) expect(await managedMainPasscode(s.siteId)).toBe(s.code);
  expect(await legacyKeyRows(db.env)).toBe(0);
  expect(await migrationRecorded(db.env)).toBe(true);
  return after;
}

// ---- snapshots ------------------------------------------------------------------------------

/** Snapshot the case's database with the database's own tool, restore it into a new owned database. */
async function snapshotAndRestore(env: Env): Promise<{ restored: Env; bytes: Buffer }> {
  await closeDbForTests();
  if (env.dialect === "sqlite") {
    const target = path.join(process.cwd(), ".data", `red5-restore-${randomUUID()}`);
    cpSync(env.location, target, { recursive: true, filter: src => !/sites\.sqlite(-wal|-shm)?$/.test(src) });
    const source = new DatabaseSync(path.join(env.location, "sites.sqlite"));
    try { await backup(source, path.join(target, "sites.sqlite")); } finally { source.close(); }
    const restored = sqliteEnv(target);
    owned.push(restored);
    console.info(`[red5] owns restored sqlite ${target}`);
    return { restored, bytes: readFileSync(path.join(target, "sites.sqlite")) };
  }
  const bytes = pgTool("pg_dump", ["-U", "t", "-d", new URL(pgBaseUrl!).pathname.slice(1), "-Fc", "-n", env.schema!]);
  const database = `red5r_${randomUUID().replaceAll("-", "")}`;
  pgTool("createdb", ["-U", "t", database]);
  const restored = pgEnv(isolatedUrl(database, env.schema!), env.schema!, database);
  owned.push(restored);
  console.info(`[red5] owns restored postgres database ${database}`);
  pgTool("pg_restore", ["-U", "t", "-d", database, "--no-owner", "--exit-on-error"], bytes);
  return { restored, bytes };
}

// ---- cases ------------------------------------------------------------------------------------

const both: Array<[Dialect, boolean]> = [["sqlite", false], ["postgres", !pgBaseUrl]];

describe.each(both)("%s: partially completed and interrupted conversion", (dialect, skip) => {
  describe.skipIf(skip)("", () => {
    it("completes a mixed pre-state on restart, leaving already-converted rows untouched", async () => {
      const db = await preUpgradeDatabase(dialect, [false, true, true, false]);
      const before = await rows(db.env);
      // Controls: the mixed state is real. Converted rows already recover; legacy rows do not.
      for (const s of db.saved) {
        if (s.legacy) await expect(managedMainPasscode(s.siteId)).rejects.toThrow();
        else expect(await managedMainPasscode(s.siteId)).toBe(s.code);
      }
      await restart();
      const after = await expectCompleted(db, before);
      db.saved.forEach((s, i) => {
        if (s.legacy) expect(after[i].ciphertext).not.toBe(before[i].ciphertext);
        else expect(after[i].ciphertext).toBe(before[i].ciphertext);
      });
    });
  });
});

describe("sqlite: interruption after rows were converted", () => {
  it("rolls back rows already converted in an aborted run, then completes on restart", async () => {
    const db = await preUpgradeDatabase("sqlite", [true, true, true]);
    const before = await rows(db.env);
    const last = db.saved.at(-1)!.siteId;
    await db.env.raw(`CREATE TRIGGER red5_interrupt BEFORE UPDATE ON main_link_passcodes WHEN OLD.site_id=${lit(last)} BEGIN SELECT RAISE(ABORT, ${lit(INTERRUPTION)}); END`);
    // Control: the trigger leaves earlier rows writable, so the run converts them before aborting.
    await closeDbForTests();
    await expect(rbacQuery("SELECT 1 AS ok")).rejects.toThrow(INTERRUPTION);
    await closeDbForTests();
    expect(await rows(db.env), "rows converted before the abort are rolled back").toEqual(before);
    expect(await legacyKeyRows(db.env)).toBe(1);
    expect(await migrationRecorded(db.env)).toBe(false);
    await db.env.raw("DROP TRIGGER red5_interrupt");
    await restart();
    await expectCompleted(db, before);
  });

  // A stand-in for killing the migration process: no TypeScript runner exists in this repository to
  // run the migration in a child process. This kills a plain node:sqlite writer that has rewritten a
  // row and removed the stored key inside an open transaction, on the application's own database.
  const writer = (file: string, siteId: string, commit: boolean) => `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(file)});
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE main_link_passcodes SET ciphertext='red5-partial' WHERE site_id=?").run(${JSON.stringify(siteId)});
    db.exec("DELETE FROM main_passcode_secret");
    ${commit ? 'db.exec("COMMIT"); db.close(); process.exit(0);' : 'process.stdout.write("red5-reached-kill\\n"); process.kill(process.pid, "SIGKILL");'}
  `;

  it("control: the same writer's committed change persists", async () => {
    const db = await preUpgradeDatabase("sqlite", [true, true]);
    await closeDbForTests();
    const child = spawnSync(process.execPath, ["-e", writer(path.join(db.env.location, "sites.sqlite"), db.saved[0].siteId, true)]);
    console.info(`[red5] committing writer pid exit status=${child.status} signal=${child.signal}`);
    expect(child.status).toBe(0);
    expect((await rows(db.env))[0].ciphertext).toBe("red5-partial");
    expect(await legacyKeyRows(db.env)).toBe(0);
  });

  it("recovers from a writer killed mid-transaction, then completes on restart", async () => {
    const db = await preUpgradeDatabase("sqlite", [true, true]);
    const before = await rows(db.env);
    await closeDbForTests();
    const child = spawnSync(process.execPath, ["-e", writer(path.join(db.env.location, "sites.sqlite"), db.saved[0].siteId, false)]);
    console.info(`[red5] killed writer pid=${child.pid} exit status=${child.status} signal=${child.signal}`);
    // Attribution: the writer reached the kill after its uncommitted writes, and raised no error.
    expect(String(child.stdout)).toContain("red5-reached-kill");
    expect(String(child.stderr)).toBe("");
    expect(child.status === 0 && child.signal === null, "the writer must not exit cleanly").toBe(false);
    expect(await rows(db.env), "an uncommitted partial write is not visible").toEqual(before);
    expect(await legacyKeyRows(db.env)).toBe(1);
    await restart();
    await expectCompleted(db, before);
  });
});

describe.skipIf(!pgBaseUrl)("postgres: the migration backend terminated mid-run", () => {
  it("rolls back rows converted before the termination, then completes on restart", async () => {
    const db = await preUpgradeDatabase("postgres", [true, true, true]);
    const before = await rows(db.env);
    // The row PostgreSQL's own collation orders last: the migration rewrites every other row first.
    const last = String((await db.env.raw<{ site_id: string }>("SELECT site_id FROM main_link_passcodes ORDER BY site_id DESC LIMIT 1"))[0].site_id);
    const holder = new pg.Client({ connectionString: db.env.location });
    await holder.connect();
    let outcome: unknown;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT site_id FROM main_link_passcodes WHERE site_id=$1 FOR UPDATE", [last]);
      const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await closeDbForTests();
      const startup = rbacQuery("SELECT 1 AS ok").then(() => "started", error => error);
      let victim: { pid: number; query: string } | undefined;
      for (let i = 0; i < 400 && !victim; i++) {
        victim = (await holder.query("SELECT pid, query FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid])).rows[0];
        if (!victim) await sleep(50);
      }
      if (!victim) {
        const activity = (await holder.query("SELECT pid, state, wait_event_type, wait_event FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()")).rows;
        console.info(`[red5] no blocked backend; activity=${JSON.stringify(activity)}; startup=${String(await Promise.race([startup, sleep(10).then(() => "pending")]))}`);
      }
      expect(victim, "the migration blocked on the held row within 20s").toBeTruthy();
      // Attribution by locks (an extended-protocol statement can report empty query text while
      // "starting"): the blocked backend is rewriting passcode rows, has read the stored key and the
      // migration markers, and is waiting on this test's transaction. Rows ordered before the held
      // one were rewritten earlier in the same transaction.
      const detail = (await holder.query(
        "SELECT a.wait_event_type, a.wait_event, (SELECT json_agg(json_build_object('mode',l.mode,'granted',l.granted,'rel',l.relation::regclass::text)) FROM pg_locks l WHERE l.pid=a.pid AND l.locktype='relation') AS locks FROM pg_stat_activity a WHERE a.pid=$1",
        [victim!.pid])).rows[0] as { wait_event_type: string; wait_event: string; locks: Array<{ mode: string; granted: boolean; rel: string }> };
      const relevant = detail.locks.filter(l => ["main_link_passcodes", "main_passcode_secret", "schema_migrations"].includes(l.rel));
      console.info(`[red5] blocked backend pid=${victim!.pid} wait=${detail.wait_event_type}/${detail.wait_event} locks=${JSON.stringify(relevant)}`);
      const held = (rel: string, mode: string) => relevant.some(l => l.rel === rel && l.mode === mode && l.granted);
      expect(detail.wait_event_type).toBe("Lock");
      expect(held("main_link_passcodes", "RowExclusiveLock"), "it is rewriting passcode rows").toBe(true);
      expect(held("main_passcode_secret", "AccessShareLock"), "it has read the stored key").toBe(true);
      expect(held("schema_migrations", "AccessShareLock"), "it is inside the migration run").toBe(true);
      console.info(`[red5] terminating migration backend pid=${victim!.pid} blocked by holder pid=${holderPid}`);
      expect((await holder.query("SELECT pg_terminate_backend($1) AS done", [victim!.pid])).rows[0].done).toBe(true);
      outcome = await startup;
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
    expect(outcome, "startup failed because its backend was terminated").toBeInstanceOf(Error);
    await closeDbForTests();
    expect(await rows(db.env), "rows converted before the termination are rolled back").toEqual(before);
    expect(await legacyKeyRows(db.env)).toBe(1);
    expect(await migrationRecorded(db.env)).toBe(false);
    await restart();
    await expectCompleted(db, before);
  });
});

describe.each([["sqlite", false], ["postgres", !(pgBaseUrl && pgContainer)]] as Array<[Dialect, boolean]>)(
  "%s: backup and restore rehearsal",
  (dialect, skip) => {
    describe.skipIf(skip)("", () => {
      it("restores a migrated snapshot: links, codes and authorized manager recovery survive; no legacy trust returns", async () => {
        const db = await preUpgradeDatabase(dialect, [true, false]);
        await restart();
        const migrated = await expectCompleted(db, await rows(db.env));
        const { restored, bytes } = await snapshotAndRestore(db.env);
        // Controls: the snapshot holds the data, and holds neither passcode key in any form. A
        // pg_dump custom archive compresses table data, so it is inspected through pg_restore's
        // own plain-SQL rendering; the SQLite backup is a plain database file.
        const readable = dialect === "postgres" ? pgTool("pg_restore", ["-f", "-"], bytes) : bytes;
        expect(readable.includes(Buffer.from(db.saved[0].siteId))).toBe(true);
        expect(readable.includes(Buffer.from(String(migrated[0].ciphertext)))).toBe(true);
        for (const key of [db.keys.recovery, db.keys.cookie]) {
          for (const form of [readable, bytes]) {
            expect(form.includes(Buffer.from(key))).toBe(false);
            expect(form.includes(Buffer.from(key, "hex"))).toBe(false);
          }
        }
        pointAppAt(restored);
        db.env = restored;
        await restart();
        expect(await rows(restored)).toEqual(migrated);
        expect(await legacyKeyRows(restored)).toBe(0);
        expect(await migrationRecorded(restored)).toBe(true);
        for (const s of db.saved) {
          const view = await db.managerView(s);
          expect(view.status).toBe(200);
          expect((await view.json()).passcode).toBe(s.code);
          expect((await db.unlock(s)).status).toBe(200);
        }
        expect((await db.strangerView(db.saved[0])).status).toBe(403);
        // Control: recovery depends on the external key, not on anything the snapshot restored.
        setKeys(synthetic(), db.keys.cookie);
        await expect(managedMainPasscode(db.saved[0].siteId)).rejects.toThrow();
      });

      it("restores a pre-upgrade snapshot only to convert and retire the stored key again", async () => {
        const db = await preUpgradeDatabase(dialect, [true, true]);
        const before = await rows(db.env);
        const { restored } = await snapshotAndRestore(db.env);
        // Control: the restored snapshot really is pre-upgrade.
        expect(await legacyKeyRows(restored)).toBe(1);
        expect(await migrationRecorded(restored)).toBe(false);
        pointAppAt(restored);
        db.env = restored;
        await restart();
        await expectCompleted(db, before);
      });
    });
  },
);

describe.each(both)("%s: static rollback precondition (not a rollback rehearsal)", (dialect, skip) => {
  describe.skipIf(skip)("", () => {
    it("the previous release's only passcode-key source is absent from a migrated database", async () => {
      // Static, from the pinned record (test/fixtures/previous-release-passcode.ts; no Git read, so
      // this runs in a depth-one checkout): the previous release reads its key from
      // main_passcode_secret and nowhere else. The record is verified against Git by the opt-in check
      // in test/history/.
      expect(PREVIOUS_FACTS.keyRead).toBe("SELECT secret FROM main_passcode_secret WHERE id='active'");
      expect(PREVIOUS_FACTS.readsOperatorKeys).toBe(false);
      const db = await preUpgradeDatabase(dialect, [true]);
      expect(await legacyKeyRows(db.env), "control: present before the upgrade").toBe(1);
      await restart();
      expect(await legacyKeyRows(db.env)).toBe(0);
      const present = dialect === "sqlite"
        ? (await db.env.raw("SELECT name FROM sqlite_master WHERE name='main_passcode_secret'")).length
        : Number((await db.env.raw<{ n: number }>("SELECT COUNT(*) AS n FROM pg_class WHERE relname='main_passcode_secret' AND relnamespace=to_regnamespace(current_schema())"))[0].n);
      expect(present, "the table itself is gone, not merely emptied").toBe(0);
    });
  });
});
