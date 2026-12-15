// CodeQL #12, RED4: no legacy grace for passcode-derived preview access.
//
// Approved requirement: preview access that was derived from a passcode admission must not
// outlive the admission trust it came from. Once that trust ends (the cookie-signing key changes,
// or the upgrade that retires the stored legacy key runs), such access is refused at once rather
// than for the rest of its lifetime.
//
// Seam: the policy decision in authorizePreview, fed by a test double for readScopedPreviewKey.
// The double maps a fixed inert label to a plain grant object. No preview credential is minted,
// signed, decrypted, forged or replayed, and no admission cookie is created; the label is not a
// credential format. Disposable SQLite data directory per case; all keys are random per run.
//
// Non-vacuity: a grant naming a passcode record that does not exist is refused (the seam can
// refuse); a non-passcode grant for a public site is still accepted at the same boundary (the
// boundary does not break preview access in general); and the passcode record's identifier is shown
// unchanged across each boundary, so a refusal must come from the grace decision, not an ID change.
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, getSite, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { authorizePreview } from "@/lib/preview-access";
import { readScopedPreviewKey, type PreviewGrant } from "@/lib/preview-key";
import type { Site } from "@/lib/types";

vi.mock("@/lib/preview-key", async importOriginal => {
  const actual = await importOriginal<typeof import("@/lib/preview-key")>();
  return { ...actual, readScopedPreviewKey: vi.fn(async () => null) };
});

const origin = "https://passcode-preview-grace.test";
const INERT = "inert-synthetic-grant-label";
const RECOVERY = "ARTIFACT_PASSCODE_RECOVERY_KEY";
const COOKIE = "ARTIFACT_PASSCODE_COOKIE_KEY";
const synthetic = () => randomBytes(32).toString("hex");
let dataDir = "";

beforeEach(async () => {
  await closeDbForTests();
  dataDir = path.join(process.cwd(), ".data", `red4-${randomUUID()}`);
  vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
  vi.stubEnv("ARTIFACT_DATA_DIR", dataDir);
  vi.stubEnv("ARTIFACT_MODERATION", "off");
});
afterEach(async () => {
  await closeDbForTests();
  vi.unstubAllEnvs();
  vi.mocked(readScopedPreviewKey).mockReset();
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* Windows may hold the file briefly */ }
});

function withKeys(recovery = synthetic(), cookie = synthetic()) {
  vi.stubEnv(RECOVERY, recovery);
  vi.stubEnv(COOKIE, cookie);
  return { recovery, cookie };
}
/** The inert label decodes to this plain grant object for the next authorization decision. */
function presentGrant(grant: PreviewGrant) {
  vi.mocked(readScopedPreviewKey).mockImplementation(async key => (key === INERT ? grant : null));
}
const decide = async (site: Site) => authorizePreview(new Request(`${origin}/api/preview/x`), (await getSite(site.id))!, INERT);
const grantFor = (site: Site, extra: Partial<PreviewGrant> = {}): PreviewGrant => ({
  versionId: site.currentVersionId, shareId: null, userId: null, anonOwnerHash: null, fingerprint: "", ...extra,
});

async function fixture() {
  const keys = withKeys();
  const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
  const { cookie } = await mintSession(new Request(origin), owner.id);
  const { site: protectedSite } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
  const { site: publicSite } = await createSite({ mode: "paste", html: "<h1>Public</h1>" }, { ownerId: owner.id });
  const put = await PUT(new Request(`${origin}/api/sites/${protectedSite.slug}/main-sharing`, {
    method: "PUT",
    headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({ action: "custom", policy: { audience: "passcode", comments: true } }),
  }), { params: Promise.resolve({ slug: protectedSite.slug }) });
  expect(put.status, "fixture: enabling a passcode").toBe(200);
  const recordId = async () => String((await rbacQuery("SELECT id FROM main_link_passcodes WHERE site_id=$1", [protectedSite.id]))[0]?.id);
  return { keys, protectedSite, publicSite, recordId };
}

describe("no legacy grace for passcode-derived preview access", () => {
  it("control: refuses a passcode-derived grant naming a record that does not exist", async () => {
    const f = await fixture();
    presentGrant(grantFor(f.protectedSite, { mainPasscodeId: createId("mcode") }));
    expect(await decide(f.protectedSite)).toBeNull();
  });

  it("control: a public site's non-passcode grant is still accepted after the cookie key changes", async () => {
    const f = await fixture();
    presentGrant(grantFor(f.publicSite));
    expect(await decide(f.publicSite)).not.toBeNull();
    withKeys(f.keys.recovery, synthetic());
    expect(await decide(f.publicSite)).not.toBeNull();
  });

  it("refuses passcode-derived access once the cookie-signing key changes", async () => {
    const f = await fixture();
    const before = await f.recordId();
    presentGrant(grantFor(f.protectedSite, { mainPasscodeId: before }));
    withKeys(f.keys.recovery, synthetic());
    expect(await f.recordId(), "the passcode record itself is unchanged").toBe(before);
    expect(await decide(f.protectedSite)).toBeNull();
  });

  it("refuses passcode-derived access from before the upgrade that retires the stored key", async () => {
    const f = await fixture();
    const before = await f.recordId();
    // Return the database to the pre-upgrade release's state: a stored key table, and no
    // migration markers after 0024. The stored value is an inert random marker; the saved passcode
    // is already readable with the recovery key, so the upgrade leaves it unchanged.
    await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
    await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1)", [randomBytes(32).toString("hex")]);
    await rbacQuery("DELETE FROM schema_migrations WHERE id>'0024-main-passcodes'");
    presentGrant(grantFor(f.protectedSite, { mainPasscodeId: before }));
    await closeDbForTests(); // restart: the upgrade runs
    expect(await rbacQuery("SELECT id FROM schema_migrations WHERE id='0025-main-passcode-recovery-key'"), "the upgrade ran").toHaveLength(1);
    expect(await f.recordId(), "the passcode record itself is unchanged").toBe(before);
    expect(await decide(f.protectedSite)).toBeNull();
  });

  it("control: a public site's non-passcode grant is still accepted after the upgrade", async () => {
    const f = await fixture();
    await rbacQuery("CREATE TABLE IF NOT EXISTS main_passcode_secret (id TEXT PRIMARY KEY, secret TEXT NOT NULL)");
    await rbacQuery("INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1)", [randomBytes(32).toString("hex")]);
    await rbacQuery("DELETE FROM schema_migrations WHERE id>'0024-main-passcodes'");
    presentGrant(grantFor(f.publicSite));
    await closeDbForTests();
    expect(await rbacQuery("SELECT id FROM schema_migrations WHERE id='0025-main-passcode-recovery-key'")).toHaveLength(1);
    expect(await decide(f.publicSite)).not.toBeNull();
  });
});
