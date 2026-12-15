// CodeQL #12, CRED2 RED (verdict 7715917828), clause 1: permission-gated manager view, recovery and
// reset with a usable key; safe refusal when the recovery key is missing or does not match; no
// access and no mutation for anyone without site.sharing.manage.
//
// "Safe refusal" for the manager view means: an explicit 503 `passcode_keys_unavailable` (the same
// contract as a missing key), no passcode in the body, no internal error, and no change to the
// stored passcode. Reset under a non-matching key is not prescribed here: either a permission-gated
// reset that yields a new code viewable under the configured key, or a safe refusal without any
// change. The test records which one the candidate does.
//
// Synthetic only: random keys, codes the candidate issued; nothing legacy is minted or presented.
// PostgreSQL cases run only when ARTIFACT_DATABASE_URL names a disposable server (own schema).
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { GET, PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { POST } from "@/app/api/sites/[slug]/main-sharing/unlock/route";

const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL?.startsWith("postgres") ? process.env.ARTIFACT_DATABASE_URL : undefined;
const origin = "https://passcode-manager.test";
const synthetic = () => randomBytes(32).toString("hex");
const owned: Array<() => Promise<void>> = [];
afterEach(async () => {
  await closeDbForTests();
  vi.unstubAllEnvs();
  for (const dispose of owned.splice(0).reverse()) await dispose();
});

type Dialect = "sqlite" | "postgres";
async function fixture(dialect: Dialect) {
  await closeDbForTests();
  if (dialect === "postgres") {
    const schema = `mgr_${randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    owned.push(async () => { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
    const url = new URL(pgBaseUrl!); url.searchParams.set("options", `-c search_path=${schema}`);
    vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
    vi.stubEnv("ARTIFACT_DATABASE_URL", url.toString());
  } else {
    const dir = `.data/mgr-${randomUUID()}`;
    owned.push(async () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the file */ } });
    vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
    vi.stubEnv("ARTIFACT_DATA_DIR", dir);
  }
  const keys = { recovery: synthetic(), cookie: synthetic() };
  vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", keys.recovery);
  vi.stubEnv("ARTIFACT_PASSCODE_COOKIE_KEY", keys.cookie);
  vi.stubEnv("ARTIFACT_MODERATION", "off");
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const stranger = await upsertUser({ authProvider: "main-code", providerSubject: createId("stranger") });
  const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
  const ownerCookie = (await mintSession(new Request(origin), owner.id)).cookie;
  const strangerCookie = (await mintSession(new Request(origin), stranger.id)).cookie;
  const ctx = { params: Promise.resolve({ slug: site.slug }) };
  const request = (method: string, credential: string, body?: unknown) => new Request(`${origin}/api/sites/${site.slug}/main-sharing`,
    { method, headers: { origin, cookie: credential, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const read = async (response: Response) => ({ status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> });
  const as = (credential: string) => ({
    view: async () => read(await GET(request("GET", credential), ctx)),
    reset: async (expectedRevision?: number) => read(await PUT(request("PUT", credential, { action: "reset-passcode", ...(expectedRevision === undefined ? {} : { expectedRevision }) }), ctx)),
  });
  const enabled = await read(await PUT(request("PUT", ownerCookie, { action: "custom", policy: { audience: "passcode", comments: true } }), ctx));
  expect(enabled.status, "fixture: the manager enables a passcode").toBe(200);
  const unlock = async (passcode: string) => (await POST(request("POST", "", { passcode }), ctx)).status;
  const stored = async () => (await rbacQuery("SELECT * FROM main_link_passcodes WHERE site_id=$1", [site.id]))[0];
  return { keys, site, manager: as(ownerCookie), stranger: as(strangerCookie), anonymous: as(""), code: String(enabled.body.passcode), revision: Number(enabled.body.revision), unlock, stored };
}
const leaks = (body: Record<string, unknown>, code: string) => JSON.stringify(body).includes(code);
/** A permission refusal: 403 for a signed-in stranger, 401 or 403 for an anonymous caller. */
const refused = (status: number) => expect([401, 403], `permission refusal, got ${status}`).toContain(status);

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgBaseUrl)(`${dialect}: manager recovery and reset`, () => {
    it("usable key: the manager views and resets; others are refused and change nothing", async () => {
      const f = await fixture(dialect);
      const view = await f.manager.view();
      expect([view.status, view.body.passcode]).toEqual([200, f.code]);
      const before = await f.stored();
      for (const who of [f.stranger, f.anonymous]) {
        const denied = await who.view();
        refused(denied.status);
        expect(leaks(denied.body, f.code)).toBe(false);
        refused((await who.reset(Number(view.body.revision))).status);
      }
      expect(await f.stored(), "no mutation by non-managers").toEqual(before);
      const reset = await f.manager.reset(Number(view.body.revision));
      expect(reset.status).toBe(200);
      const fresh = String(reset.body.passcode);
      expect(fresh).not.toBe(f.code);
      expect((await f.manager.view()).body.passcode).toBe(fresh);
      expect([await f.unlock(f.code), await f.unlock(fresh)]).toEqual([403, 200]);
    });

    it("missing recovery key: the manager view and reset refuse with 503 and change nothing; others are still refused", async () => {
      const f = await fixture(dialect);
      const before = await f.stored();
      vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", "");
      const view = await f.manager.view();
      expect([view.status, view.body.code, view.body.passcode]).toEqual([503, "passcode_keys_unavailable", undefined]);
      const reset = await f.manager.reset(f.revision);
      expect([reset.status, reset.body.code]).toEqual([503, "passcode_keys_unavailable"]);
      for (const who of [f.stranger, f.anonymous]) {
        refused((await who.view()).status);
        refused((await who.reset(f.revision)).status);
      }
      expect(await f.stored(), "no mutation").toEqual(before);
    });

    it("non-matching recovery key: the manager view refuses safely (503 passcode_keys_unavailable, no code) and changes nothing", async () => {
      const f = await fixture(dialect);
      const before = await f.stored();
      vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", synthetic());
      const view = await f.manager.view();
      console.info(`[cred2] ${dialect} manager view under a non-matching recovery key: status=${view.status} code=${String(view.body.code ?? "-")}`);
      expect(leaks(view.body, f.code), "no code in the body").toBe(false);
      expect(view.status, "not an internal error").not.toBe(500);
      expect([view.status, view.body.code]).toEqual([503, "passcode_keys_unavailable"]);
      expect(await f.stored(), "viewing changes nothing").toEqual(before);
    });

    it("non-matching recovery key: non-managers are still refused and change nothing", async () => {
      const f = await fixture(dialect);
      const before = await f.stored();
      vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", synthetic());
      for (const who of [f.stranger, f.anonymous]) {
        const denied = await who.view();
        refused(denied.status);
        expect(leaks(denied.body, f.code)).toBe(false);
        refused((await who.reset(f.revision)).status);
        refused((await who.reset()).status);
      }
      expect(await f.stored(), "no mutation").toEqual(before);
    });

    it("non-matching recovery key: a manager reset either yields a new viewable code or refuses without change (records which)", async () => {
      const f = await fixture(dialect);
      const before = await f.stored();
      vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", synthetic());
      const withoutView = await f.manager.reset(); // what a manager can send without first loading the view
      const after = await f.stored();
      console.info(`[cred2] ${dialect} manager reset under a non-matching recovery key, no revision: status=${withoutView.status} newCodeShown=${typeof withoutView.body.passcode === "string"} changed=${JSON.stringify(after) !== JSON.stringify(before)}`);
      if (withoutView.status === 200) {
        const fresh = String(withoutView.body.passcode);
        expect(fresh).not.toBe(f.code);
        const view = await f.manager.view();
        expect([view.status, view.body.passcode], "the new code is viewable under the configured key").toEqual([200, fresh]);
        expect([await f.unlock(f.code), await f.unlock(fresh)]).toEqual([403, 200]);
      } else {
        expect([withoutView.status, withoutView.body.code], "safe refusal").toEqual([503, "passcode_keys_unavailable"]);
        expect(after, "no mutation").toEqual(before);
      }
    });
  });
}
