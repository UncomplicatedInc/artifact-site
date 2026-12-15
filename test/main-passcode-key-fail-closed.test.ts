// CodeQL #12, slice 1 (RED): passcode paths fail closed without operator keys, and the two keys
// are genuinely independent. Drives the real routes against the sqlite test store with synthetic
// keys only; nothing here reproduces an exploit or touches a real credential.
//
// Expected behaviour once implemented:
//   - With either key missing, turning on the passcode audience or resetting the passcode answers
//     503 and writes nothing; unlock answers 503 without Set-Cookie; manager recovery rejects; an
//     earlier admission cookie admits no one. Other audiences keep working.
//   - Changing only the cookie key ends every admission cookie while manager recovery still shows
//     the same passcode; changing only the recovery key makes recovery fail closed while admission
//     cookies keep working.
//   - No code path generates or stores a fallback key in the database.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDbForTests, createId, getSite, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { GET, PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { POST } from "@/app/api/sites/[slug]/main-sharing/unlock/route";
import { admittedMainPasscode, managedMainPasscode } from "@/lib/main-passcode";

const origin = "https://passcode-keys.test";
const RECOVERY = "ARTIFACT_PASSCODE_RECOVERY_KEY";
const COOKIE = "ARTIFACT_PASSCODE_COOKIE_KEY";
const synthetic = () => randomBytes(32).toString("hex");

afterEach(async () => { await closeDbForTests(); vi.unstubAllEnvs(); });
// The sqlite test store persists across cases in a file; clear any legacy stored key so each case
// observes only what its own requests created.
beforeEach(async () => {
  const [table] = await rbacQuery("SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'");
  if (table) await rbacQuery("DELETE FROM main_passcode_secret");
});

function withKeys(recovery = synthetic(), cookie = synthetic()) {
  vi.stubEnv(RECOVERY, recovery);
  vi.stubEnv(COOKIE, cookie);
  return { recovery, cookie };
}
function withoutKey(name: typeof RECOVERY | typeof COOKIE) { vi.stubEnv(name, ""); }

async function fixture() {
  vi.stubEnv("ARTIFACT_MODERATION", "off");
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
  const { cookie } = await mintSession(new Request(origin), owner.id);
  const ctx = { params: Promise.resolve({ slug: site.slug }) };
  const request = (method = "GET", body?: unknown, credential = cookie) => new Request(`${origin}/api/sites/${site.slug}/main-sharing`, { method, headers: { origin, cookie: credential, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const save = (audience: string) => PUT(request("PUT", { action: "custom", policy: { audience, comments: true } }), ctx);
  const unlock = (passcode: string) => POST(request("POST", { passcode }, ""), ctx);
  const visitor = (admission: string) => request("GET", undefined, admission);
  return { site, ctx, request, save, unlock, visitor };
}
async function storedFallbackKeys(): Promise<number> {
  // The legacy table may be dropped by a later slice; absence also means "no stored fallback".
  const [table] = await rbacQuery("SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'");
  return table ? (await rbacQuery("SELECT id FROM main_passcode_secret")).length : 0;
}
const admissionOf = (response: Response) => response.headers.get("set-cookie")!.split(";")[0];

it.each([RECOVERY, COOKIE] as const)("refuses to enable a passcode when %s is missing and stores no fallback key", async missing => {
  withKeys();
  withoutKey(missing);
  const f = await fixture();
  const response = await f.save("passcode");
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: "passcode_keys_unavailable" });
  expect(await rbacQuery("SELECT site_id FROM main_link_passcodes WHERE site_id=$1", [f.site.id])).toEqual([]);
  const [state] = await rbacQuery("SELECT audience FROM site_sharing_state WHERE site_id=$1", [f.site.id]);
  expect(state?.audience).not.toBe("passcode");
  expect(await storedFallbackKeys()).toBe(0);
});

// Guard, expected to pass before and after the change: the fix must not block other audiences.
it("keeps non-passcode sharing changes working while passcode keys are missing", async () => {
  withoutKey(RECOVERY);
  withoutKey(COOKIE);
  const f = await fixture();
  expect((await f.save("anyone")).status).toBe(200);
  expect(await storedFallbackKeys()).toBe(0);
});

it("refuses to reset a passcode while the recovery key is missing", async () => {
  withKeys();
  const f = await fixture();
  const state = await (await f.save("passcode")).json();
  withoutKey(RECOVERY);
  const reset = await PUT(f.request("PUT", { action: "reset-passcode", expectedRevision: state.revision }), f.ctx);
  expect(reset.status).toBe(503);
  const [row] = await rbacQuery("SELECT id FROM main_link_passcodes WHERE site_id=$1", [f.site.id]);
  expect(row).toBeTruthy();
});

it("issues no admission cookie when the cookie key is missing, even for the right passcode", async () => {
  withKeys();
  const f = await fixture();
  const { passcode } = await (await f.save("passcode")).json();
  withoutKey(COOKIE);
  const unlocked = await f.unlock(passcode);
  expect(unlocked.status).toBe(503);
  expect(unlocked.headers.get("set-cookie")).toBeNull();
});

it("admits no one with an earlier cookie once the cookie key is removed, without throwing", async () => {
  withKeys();
  const f = await fixture();
  const { passcode } = await (await f.save("passcode")).json();
  const admission = admissionOf(await f.unlock(passcode));
  const site = (await getSite(f.site.id))!;
  expect(await admittedMainPasscode(f.visitor(admission), site)).not.toBeNull(); // sanity: valid while keyed
  withoutKey(COOKIE);
  await expect(admittedMainPasscode(f.visitor(admission), site)).resolves.toBeNull();
});

it("fails manager recovery closed when the recovery key is missing", async () => {
  withKeys();
  const f = await fixture();
  await f.save("passcode");
  withoutKey(RECOVERY);
  await expect(managedMainPasscode(f.site.id)).rejects.toMatchObject({ statusCode: 503, code: "passcode_keys_unavailable" });
  const response = await GET(f.request(), f.ctx);
  expect(response.status).toBe(503);
  expect(JSON.stringify(await response.json())).not.toMatch(/"passcode":"[2-9A-HJ-NP-Z]{6}"/);
});

it("changing only the cookie key ends admission but keeps manager recovery", async () => {
  const { recovery } = withKeys();
  const f = await fixture();
  const { passcode } = await (await f.save("passcode")).json();
  const admission = admissionOf(await f.unlock(passcode));
  withKeys(recovery, synthetic());
  const site = (await getSite(f.site.id))!;
  expect(await admittedMainPasscode(f.visitor(admission), site)).toBeNull();
  expect(await managedMainPasscode(f.site.id)).toBe(passcode);
});

it("changing only the recovery key fails recovery closed but keeps admission cookies", async () => {
  const { cookie } = withKeys();
  const f = await fixture();
  const { passcode } = await (await f.save("passcode")).json();
  const admission = admissionOf(await f.unlock(passcode));
  withKeys(synthetic(), cookie);
  const site = (await getSite(f.site.id))!;
  expect(await admittedMainPasscode(f.visitor(admission), site)).not.toBeNull();
  await expect(managedMainPasscode(f.site.id)).rejects.toThrow();
});

it("preserves manager recovery and existing codes across restarts with the same keys", async () => {
  const keys = withKeys();
  const f = await fixture();
  const { passcode } = await (await f.save("passcode")).json();
  await closeDbForTests(); // simulate a process restart against the same store
  withKeys(keys.recovery, keys.cookie);
  expect(await managedMainPasscode(f.site.id)).toBe(passcode);
  expect((await f.unlock(passcode)).status).toBe(200);
  expect(await storedFallbackKeys()).toBe(0);
});
