// CodeQL #12, RED6: is an interrupted recovery-key migration a controlled failed startup?
//
// RED5 run 8 passed its assertions but ended with an uncaught "Connection terminated unexpectedly"
// that, in one process, could not be attributed to the application rather than the test driver.
// Here application startup runs in its own process (test/fixtures/red6-startup-probe.ts, via
// test/fixtures/red6-probe.vitest.config.ts). This file prepares the disposable database, holds a
// row lock, terminates only a backend the child's application code opened, and opens no
// application connection while the child runs. The child writes structured markers: which code
// opened each connection, the startup outcome, and any client "error" emitted with no listener.
//
// Expected for the restartability clause: the terminated migration fails startup with the database
// error (57P01) reported to the caller, not suppressed; no unhandled client error comes from the
// application; the child exits cleanly; and, independently, the rollback/restart invariants hold.
//
// Controls: an uninterrupted child startup completes the migration with no unhandled error; and a
// harness-owned bare client terminated the same way IS recorded as an unhandled error attributed to
// the harness, so the detector and its attribution work.
//
// Runs only when ARTIFACT_DATABASE_URL names a disposable server (one schema per case, dropped
// afterwards); otherwise skipped, which is an environment gap, not a result. Synthetic data only.
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { createPasscode, hashPasscode } from "@/lib/share";
import { managedMainPasscode } from "@/lib/main-passcode";
import { PUT } from "@/app/api/sites/[slug]/main-sharing/route";

const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL;
const evidenceDir = process.env.RED6_EVIDENCE_DIR || tmpdir();
const origin = "https://passcode-startup.test";
const MIGRATION = "0025-main-passcode-recovery-key";
const ROOT = process.cwd();
const VITEST = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
const PROBE_CONFIG = path.join(ROOT, "test", "fixtures", "red6-probe.vitest.config.ts");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const synthetic = () => randomBytes(32).toString("hex");

type Marker = { event: string; origin?: string; backendPid?: number; outcome?: string; code?: string; message?: string; workerPid?: number; mode?: string };
type Child = { done: Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>; markers(): Marker[]; childPid?: number };

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  await closeDbForTests();
  vi.unstubAllEnvs();
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function disposableSchema() {
  await closeDbForTests();
  const schema = `red6_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(pgBaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const raw = new pg.Pool({ connectionString: url.toString(), max: 1 });
  cleanup.push(async () => { await raw.end(); await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
  vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
  vi.stubEnv("ARTIFACT_DATABASE_URL", url.toString());
  console.info(`[red6] owns schema ${schema}`);
  return { schema, url: url.toString(), raw: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await raw.query(sql, params)).rows as T[] };
}

/** Three passcode-protected sites in the previous release's at-rest form, markers rolled back to 0024. */
async function preUpgrade() {
  const db = await disposableSchema();
  const keys = { recovery: synthetic(), cookie: synthetic() };
  vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", keys.recovery);
  vi.stubEnv("ARTIFACT_PASSCODE_COOKIE_KEY", keys.cookie);
  vi.stubEnv("ARTIFACT_MODERATION", "off");
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const cookie = (await mintSession(new Request(origin), owner.id)).cookie;
  const legacyKey = randomBytes(32);
  const saved: Array<{ siteId: string; code: string }> = [];
  for (let i = 0; i < 3; i++) {
    const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
    const put = await PUT(new Request(`${origin}/api/sites/${site.slug}/main-sharing`, {
      method: "PUT", headers: { origin, cookie, "content-type": "application/json" },
      body: JSON.stringify({ action: "custom", policy: { audience: "passcode", comments: true } }),
    }), { params: Promise.resolve({ slug: site.slug }) });
    expect(put.status, "fixture: enabling a passcode").toBe(200);
    const id = String((await rbacQuery("SELECT id FROM main_link_passcodes WHERE site_id=$1", [site.id]))[0].id);
    const code = createPasscode(), nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", legacyKey, nonce);
    cipher.setAAD(Buffer.from(`main-passcode-v1|${site.id}|${id}`));
    const body = Buffer.concat([cipher.update(code), cipher.final()]);
    // CRED1 fixture change: the previous release stored an unkeyed passcode_hash per row; the
    // candidate's own start retires the column, so rebuild it (nullable TEXT) with the row's value.
    // The pre-upgrade state is therefore the same as before this change.
    if (!(await rbacQuery("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes' AND column_name='passcode_hash'")).length)
      await rbacQuery("ALTER TABLE main_link_passcodes ADD COLUMN passcode_hash TEXT");
    await rbacQuery("UPDATE main_link_passcodes SET ciphertext=$1,passcode_hash=$2 WHERE site_id=$3",
      [Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url"), hashPasscode(code), site.id]);
    saved.push({ siteId: site.id, code });
  }
  await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
  await rbacQuery("DELETE FROM main_passcode_secret");
  await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1)", [legacyKey.toString("hex")]);
  await rbacQuery("DELETE FROM schema_migrations WHERE id>'0024-main-passcodes'");
  await closeDbForTests(); // this process holds no application connection while the child runs
  return { ...db, keys, saved };
}

// Every column, so the rollback check covers the previous release's verifier column too.
const rows = (db: Awaited<ReturnType<typeof preUpgrade>>) =>
  db.raw("SELECT * FROM main_link_passcodes ORDER BY site_id");
const verifierRetired = async (db: Awaited<ReturnType<typeof preUpgrade>>) =>
  (await db.raw("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes' AND column_name='passcode_hash'")).length === 0;
async function legacyKeyRows(db: Awaited<ReturnType<typeof preUpgrade>>) {
  if (!(await db.raw<{ p: boolean }>("SELECT to_regclass('main_passcode_secret') IS NOT NULL AS p"))[0].p) return 0;
  return Number((await db.raw<{ n: number }>("SELECT COUNT(*) AS n FROM main_passcode_secret"))[0].n);
}
const recorded = async (db: Awaited<ReturnType<typeof preUpgrade>>) =>
  (await db.raw("SELECT id FROM schema_migrations WHERE id=$1", [MIGRATION])).length === 1;

/** Starts the probe process; bounded at 150 s. Its stdout/stderr are saved as evidence. */
function startChild(label: string, mode: "app" | "harness", db: { url: string; keys: { recovery: string; cookie: string } }): Child {
  const dir = mkdtempSync(path.join(evidenceDir, `red6-${label}-`));
  const markerFile = path.join(dir, "markers.jsonl");
  writeFileSync(markerFile, "");
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^VITEST/.test(k) && k !== "NODE_OPTIONS") env[k] = v;
  Object.assign(env, {
    ARTIFACT_DB_DRIVER: "postgres", ARTIFACT_DATABASE_URL: db.url, ARTIFACT_MODERATION: "off",
    ARTIFACT_DATA_DIR: path.join(dir, "data"), ARTIFACT_STORAGE_DRIVER: "local",
    ARTIFACT_PASSCODE_RECOVERY_KEY: db.keys.recovery, ARTIFACT_PASSCODE_COOKIE_KEY: db.keys.cookie,
    RED6_MARKERS: markerFile, RED6_MODE: mode,
  });
  const child = spawn(process.execPath, [VITEST, "run", "--config", PROBE_CONFIG, "--reporter=verbose"], { cwd: ROOT, env: env as NodeJS.ProcessEnv });
  let stdout = "", stderr = "";
  child.stdout.on("data", d => { stdout += d; });
  child.stderr.on("data", d => { stderr += d; });
  const timer = setTimeout(() => child.kill(), 150_000);
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(resolve => {
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      writeFileSync(path.join(dir, "child.stdout.log"), stdout);
      writeFileSync(path.join(dir, "child.stderr.log"), stderr);
      writeFileSync(path.join(dir, "child.exit"), `code=${code} signal=${signal}\n`);
      console.info(`[red6] child ${label} pid=${child.pid} exit code=${code} signal=${signal} evidence=${dir}`);
      resolve({ code, signal, stdout, stderr });
    });
  });
  cleanup.push(async () => { if (child.exitCode === null) child.kill(); await done; });
  const markers = () => (existsSync(markerFile) ? readFileSync(markerFile, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Marker) : []);
  return { done, markers, childPid: child.pid };
}
async function waitFor<T>(what: string, probe: () => Promise<T | undefined> | T | undefined, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

describe.skipIf(!pgBaseUrl)("postgres: interrupted startup migration, observed in a separate process", () => {
  it("control: an uninterrupted startup completes the migration with no unhandled client error", async () => {
    const db = await preUpgrade();
    const before = await rows(db);
    const child = startChild("control-app", "app", db);
    const exit = await child.done;
    const markers = child.markers();
    console.info(`[red6] markers control-app ${JSON.stringify(markers)}`);
    expect(markers.some(m => m.event === "client-connect" && m.origin === "app"), "the child's application opened its own connection").toBe(true);
    expect(markers.find(m => m.event === "startup")?.outcome).toBe("started");
    expect(markers.filter(m => m.event === "unhandled-client-error")).toEqual([]);
    expect(exit.code).toBe(0);
    expect((await rows(db)).map(r => [r.site_id, r.id])).toEqual(before.map(r => [r.site_id, r.id]));
    expect(await verifierRetired(db), "the unkeyed verifier is retired on success").toBe(true);
    expect(await legacyKeyRows(db)).toBe(0);
    expect(await recorded(db)).toBe(true);
  });

  it("control: a harness-owned client terminated the same way is detected and attributed to the harness", async () => {
    const db = await disposableSchema();
    const child = startChild("control-harness", "harness", { url: db.url, keys: { recovery: synthetic(), cookie: synthetic() } });
    const ready = await waitFor("the harness client", () => child.markers().find(m => m.event === "harness-ready"));
    const admin = new pg.Client({ connectionString: pgBaseUrl });
    await admin.connect();
    try {
      await waitFor("the harness query to run", async () =>
        (await admin.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND state='active'", [ready.backendPid])).rowCount ? true : undefined);
      expect((await admin.query("SELECT pg_terminate_backend($1) AS done", [ready.backendPid])).rows[0].done).toBe(true);
    } finally { await admin.end(); }
    const exit = await child.done;
    const markers = child.markers();
    console.info(`[red6] markers control-harness ${JSON.stringify(markers)}`);
    expect(markers.find(m => m.event === "harness-query")).toMatchObject({ outcome: "rejected", code: "57P01" });
    expect(markers.filter(m => m.event === "unhandled-client-error")).toEqual([
      expect.objectContaining({ origin: "harness", backendPid: ready.backendPid }),
    ]);
    expect(exit.code, "an unhandled client error fails the process").not.toBe(0);
  });

  it("an interrupted migration is a controlled failed startup, and restart completes", { timeout: 240_000 }, async () => {
    const db = await preUpgrade();
    const before = await rows(db);
    const last = String((await db.raw<{ site_id: string }>("SELECT site_id FROM main_link_passcodes ORDER BY site_id DESC LIMIT 1"))[0].site_id);
    const holder = new pg.Client({ connectionString: db.url });
    await holder.connect();
    // Observe from a separate, autocommit connection: inside the holder's transaction,
    // pg_stat_activity is a snapshot taken at first use and would never show the child.
    const observer = new pg.Client({ connectionString: db.url });
    await observer.connect();
    let child: Child;
    let victim: number;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT site_id FROM main_link_passcodes WHERE site_id=$1 FOR UPDATE", [last]);
      const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number;
      child = startChild("interrupted-app", "app", db);
      victim = await waitFor("the migration to block on the held row", async () =>
        (await observer.query("SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [holderPid])).rows[0]?.pid as number | undefined,
      ).catch(async error => {
        const activity = (await observer.query("SELECT pid, datname, backend_type, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers, left(query, 160) AS query FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()")).rows;
        const waiting = (await observer.query("SELECT pid, locktype, mode, relation::regclass::text AS rel FROM pg_locks WHERE NOT granted")).rows;
        console.info(`[red6] ungranted locks=${JSON.stringify(waiting)}`);
        console.info(`[red6] no blocked backend; holder=${holderPid} markers=${JSON.stringify(child.markers())} activity=${JSON.stringify(activity)}`);
        throw error;
      });
      // Attribution: the blocked backend was opened by the child's application code, and holds the
      // migration's locks (rewriting passcode rows, having read the stored key and the markers).
      const appBackends = child.markers().filter(m => m.event === "client-connect" && m.origin === "app").map(m => m.backendPid);
      expect(appBackends, "the blocked backend belongs to the child's application").toContain(victim);
      const locks = (await observer.query("SELECT l.mode, l.relation::regclass::text AS rel FROM pg_locks l WHERE l.pid=$1 AND l.locktype='relation' AND l.granted", [victim])).rows as Array<{ mode: string; rel: string }>;
      for (const [rel, mode] of [["main_link_passcodes", "RowExclusiveLock"], ["main_passcode_secret", "AccessShareLock"], ["schema_migrations", "AccessShareLock"]])
        expect(locks.some(l => l.rel === rel && l.mode === mode), `${rel} ${mode}`).toBe(true);
      console.info(`[red6] terminating application migration backend pid=${victim} (holder pid=${holderPid})`);
      expect((await observer.query("SELECT pg_terminate_backend($1) AS done", [victim])).rows[0].done).toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await observer.end();
    }
    const exit = await child!.done;
    const markers = child!.markers();
    console.info(`[red6] markers interrupted-app ${JSON.stringify(markers)}`);

    // Independent invariants: nothing the interrupted run did survived, and a restart completes.
    expect(await rows(db), "rows rewritten before the termination are rolled back").toEqual(before);
    expect(await legacyKeyRows(db)).toBe(1);
    expect(await recorded(db)).toBe(false);
    await closeDbForTests();
    await rbacQuery("SELECT 1 AS ok"); // restart in this process
    expect((await rows(db)).map(r => [r.site_id, r.id])).toEqual(before.map(r => [r.site_id, r.id]));
    expect(await verifierRetired(db), "the unkeyed verifier is retired on success").toBe(true);
    for (const s of db.saved) expect(await managedMainPasscode(s.siteId)).toBe(s.code);
    expect(await legacyKeyRows(db)).toBe(0);
    expect(await recorded(db)).toBe(true);

    // The clause: a controlled failed startup that reports the database error, without an
    // unhandled client error from the application, and a clean process exit.
    expect(markers.find(m => m.event === "startup"), "startup reports the termination to its caller").toMatchObject({ outcome: "rejected", code: "57P01" });
    expect(markers.filter(m => m.event === "unhandled-client-error" && m.origin === "app"), "no unhandled client error from the application").toEqual([]);
    expect(exit.code, "the startup process exits cleanly").toBe(0);
  });
});
