// CodeQL #12, RED4: the already-approved fail-closed passcode key behaviour, on PostgreSQL.
//
// test/main-passcode-key-fail-closed.test.ts covers this on SQLite only (its fallback-key helper
// reads sqlite_master). This file checks the same behaviour on a disposable PostgreSQL server,
// detecting a stored fallback key through PostgreSQL's own catalog (to_regclass). Every refusal is
// paired with a control showing the same operation succeeds with valid keys, so a refusal cannot
// pass merely because the operation is broken.
//
// Runs only when ARTIFACT_DATABASE_URL names a disposable server; each case uses its own schema,
// dropped afterwards. Without a server every case is skipped: an environment gap, not a result.
// All keys are random per run; admission cookies come only from the product's own unlock route.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, getSite, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { GET, PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { POST } from "@/app/api/sites/[slug]/main-sharing/unlock/route";
import { admittedMainPasscode, managedMainPasscode } from "@/lib/main-passcode";

const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL;
const origin = "https://passcode-keys-pg.test";
const RECOVERY = "ARTIFACT_PASSCODE_RECOVERY_KEY";
const COOKIE = "ARTIFACT_PASSCODE_COOKIE_KEY";
const synthetic = () => randomBytes(32).toString("hex");

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await closeDbForTests();
  vi.unstubAllEnvs();
  if (cleanup) { await cleanup(); cleanup = null; }
});

async function isolatedSchema() {
  await closeDbForTests();
  const schema = `red4_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(pgBaseUrl!);
  url.searchParams.set("options", `-c search_path=${schema}`);
  vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
  vi.stubEnv("ARTIFACT_DATABASE_URL", url.toString());
  cleanup = async () => { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); };
}
function withKeys(recovery = synthetic(), cookie = synthetic()) {
  vi.stubEnv(RECOVERY, recovery);
  vi.stubEnv(COOKIE, cookie);
  return { recovery, cookie };
}
const withoutKey = (name: typeof RECOVERY | typeof COOKIE) => vi.stubEnv(name, "");

/** Rows in a stored passcode-key table, read through PostgreSQL's catalog; an absent table counts as none. */
async function storedFallbackKeys(): Promise<number> {
  const [found] = await rbacQuery("SELECT to_regclass('main_passcode_secret') IS NOT NULL AS present");
  if (found?.present !== true) return 0;
  return Number((await rbacQuery("SELECT COUNT(*) AS n FROM main_passcode_secret"))[0].n);
}

async function fixture() {
  await isolatedSchema();
  const keys = withKeys();
  vi.stubEnv("ARTIFACT_MODERATION", "off");
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
  const { cookie } = await mintSession(new Request(origin), owner.id);
  const ctx = { params: Promise.resolve({ slug: site.slug }) };
  const request = (method = "GET", body?: unknown, credential = cookie) => new Request(`${origin}/api/sites/${site.slug}/main-sharing`, { method, headers: { origin, cookie: credential, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const save = (audience: string) => PUT(request("PUT", { action: "custom", policy: { audience, comments: true } }), ctx);
  const reset = (expectedRevision: number) => PUT(request("PUT", { action: "reset-passcode", expectedRevision }), ctx);
  const unlock = (passcode: string) => POST(request("POST", { passcode }, ""), ctx);
  const visitor = (admission: string) => request("GET", undefined, admission);
  // CRED1: the stored passcode is identified by id and its recovery-key ciphertext (the unkeyed
  // passcode_hash column is retired); unchanged ciphertext is a stronger "kept" proof.
  const row = async () => (await rbacQuery("SELECT id,ciphertext FROM main_link_passcodes WHERE site_id=$1", [site.id]))[0];
  const audience = async () => (await rbacQuery("SELECT audience FROM site_sharing_state WHERE site_id=$1", [site.id]))[0]?.audience;
  const current = async () => (await getSite(site.id))!;
  return { keys, site, request, save, reset, unlock, visitor, row, audience, current, ctx };
}
const admissionOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];

describe.skipIf(!pgBaseUrl)("postgres: passcode keys fail closed", () => {
  it("harness: the catalog check detects a stored key table and its rows", async () => {
    await isolatedSchema();
    withKeys();
    expect(await storedFallbackKeys()).toBe(0);
    await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
    expect(await storedFallbackKeys()).toBe(0);
    await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active','synthetic-marker')");
    expect(await storedFallbackKeys()).toBe(1);
    await rbacQuery("DROP TABLE main_passcode_secret");
    expect(await storedFallbackKeys()).toBe(0);
  });

  it("control: enabling a passcode succeeds with both keys and stores no key", async () => {
    const f = await fixture();
    const response = await f.save("passcode");
    expect(response.status).toBe(200);
    expect((await response.json()).passcode).toMatch(/^[2-9A-HJ-NP-Z]{6}$/);
    expect(await f.row()).toBeTruthy();
    expect(await storedFallbackKeys()).toBe(0);
  });

  it.each([RECOVERY, COOKIE] as const)("refuses to enable a passcode without %s and stores no fallback key", async missing => {
    const f = await fixture();
    withoutKey(missing);
    const response = await f.save("passcode");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "passcode_keys_unavailable" });
    expect(await f.row()).toBeUndefined();
    expect(await f.audience()).not.toBe("passcode");
    expect(await storedFallbackKeys()).toBe(0);
  });

  it("allows non-passcode sharing changes without keys and stores no fallback key", async () => {
    const f = await fixture();
    withoutKey(RECOVERY);
    withoutKey(COOKIE);
    expect((await f.save("anyone")).status).toBe(200);
    expect(await f.audience()).toBe("anyone");
    expect(await storedFallbackKeys()).toBe(0);
  });

  it("resets a passcode with keys (control), and refuses a reset without the recovery key", async () => {
    const f = await fixture();
    const first = await (await f.save("passcode")).json();
    const reset = await f.reset(first.revision);
    expect(reset.status).toBe(200);
    const after = await reset.json();
    expect(after.passcode).not.toBe(first.passcode);
    const kept = await f.row();
    withoutKey(RECOVERY);
    expect((await f.reset(after.revision)).status).toBe(503);
    expect(await f.row()).toEqual(kept);
  });

  it("issues an admission cookie with keys (control), and none without the cookie key", async () => {
    const f = await fixture();
    const { passcode } = await (await f.save("passcode")).json();
    const allowed = await f.unlock(passcode);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("set-cookie")).toContain("ah_main_");
    withoutKey(COOKIE);
    const refused = await f.unlock(passcode);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("set-cookie")).toBeNull();
  });

  it("admits an earlier cookie with keys (control), and no one once the cookie key is removed", async () => {
    const f = await fixture();
    const { passcode } = await (await f.save("passcode")).json();
    const admission = admissionOf(await f.unlock(passcode));
    expect(await admittedMainPasscode(f.visitor(admission), await f.current())).not.toBeNull();
    withoutKey(COOKIE);
    await expect(admittedMainPasscode(f.visitor(admission), await f.current())).resolves.toBeNull();
  });

  it("shows managers the passcode with keys (control), and fails closed without the recovery key", async () => {
    const f = await fixture();
    const { passcode } = await (await f.save("passcode")).json();
    expect(await managedMainPasscode(f.site.id)).toBe(passcode);
    expect((await (await GET(f.request(), f.ctx)).json()).passcode).toBe(passcode);
    withoutKey(RECOVERY);
    await expect(managedMainPasscode(f.site.id)).rejects.toMatchObject({ statusCode: 503, code: "passcode_keys_unavailable" });
    const response = await GET(f.request(), f.ctx);
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain(passcode);
  });

  it("changing only the cookie key ends admission but keeps manager recovery", async () => {
    const f = await fixture();
    const { passcode } = await (await f.save("passcode")).json();
    const admission = admissionOf(await f.unlock(passcode));
    withKeys(f.keys.recovery, synthetic());
    expect(await admittedMainPasscode(f.visitor(admission), await f.current())).toBeNull();
    expect(await managedMainPasscode(f.site.id)).toBe(passcode);
  });

  it("changing only the recovery key fails recovery closed but keeps admission", async () => {
    const f = await fixture();
    const { passcode } = await (await f.save("passcode")).json();
    const admission = admissionOf(await f.unlock(passcode));
    withKeys(synthetic(), f.keys.cookie);
    expect(await admittedMainPasscode(f.visitor(admission), await f.current())).not.toBeNull();
    await expect(managedMainPasscode(f.site.id)).rejects.toThrow();
  });

  it("keeps manager recovery and existing codes across a restart with the same keys", async () => {
    const f = await fixture();
    const { passcode } = await (await f.save("passcode")).json();
    await closeDbForTests();
    withKeys(f.keys.recovery, f.keys.cookie);
    expect(await managedMainPasscode(f.site.id)).toBe(passcode);
    expect((await f.unlock(passcode)).status).toBe(200);
    expect(await storedFallbackKeys()).toBe(0);
  });
});
