// The home-page sign-in gate: an opt-in setting that replaces the home page's upload controls
// with a sign-in prompt for anyone not signed in. It is presentation only — creation is still
// decided by the create policy — so these tests pin the setting's precedence, the decision for
// signed-in vs anonymous visitors, and the boot report's warning when nobody could sign in.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbForTests, upsertUser } from "@/lib/db";
import { mintSession } from "@/lib/session";
import { describeSettings, policy, updateSettings } from "@/lib/settings";
import { describeRuntime } from "@/lib/runtime";
import { homeSignInRequired } from "@/lib/home-gate";

const dirs: string[] = [];
const ENV = ["ARTIFACT_HOME_REQUIRES_SIGN_IN", "ARTIFACT_OIDC_ISSUER", "ARTIFACT_OIDC_CLIENT_ID", "ARTIFACT_OIDC_CLIENT_SECRET", "ARTIFACT_PUBLIC_URL"];

async function resetPostgres(): Promise<void> {
  if (process.env.ARTIFACT_DB_DRIVER !== "postgres") return;
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.ARTIFACT_DATABASE_URL, max: 1 });
  try { await pool.query("TRUNCATE users, sessions, settings, admin_log CASCADE"); }
  catch (error) { if ((error as { code?: string }).code !== "42P01") throw error; }
  finally { await pool.end(); }
}
beforeEach(async () => { await resetPostgres(); const d = mkdtempSync(join(tmpdir(), "home-gate-")); dirs.push(d); process.env.ARTIFACT_DATA_DIR = d; });
afterEach(async () => { await closeDbForTests(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const k of ["ARTIFACT_DATA_DIR", ...ENV]) delete process.env[k]; });

const ORIGIN = "https://x";
const req = (headers: Record<string, string> = {}) => new Request(`${ORIGIN}/`, { headers: { "x-forwarded-proto": "https", ...headers } });

describe("homeRequiresSignIn setting", () => {
  it("defaults to off, follows the environment, and a console value wins", async () => {
    expect(policy.homeRequiresSignIn).toBe(false);
    process.env.ARTIFACT_HOME_REQUIRES_SIGN_IN = "on";
    expect(policy.homeRequiresSignIn).toBe(true);
    await updateSettings({ homeRequiresSignIn: "off" }, "usr_admin");
    expect(policy.homeRequiresSignIn).toBe(false);
    await updateSettings({ homeRequiresSignIn: null }, "usr_admin");
    expect(policy.homeRequiresSignIn).toBe(true);
    const view = (await describeSettings()).find((s) => s.key === "homeRequiresSignIn")!;
    expect(view).toMatchObject({ kind: "enum", options: ["on", "off"], source: "environment", value: "on", env: "ARTIFACT_HOME_REQUIRES_SIGN_IN" });
  });

  it("treats anything but an explicit on as off", () => {
    for (const raw of ["", "off", "yes", "true", "1"]) {
      process.env.ARTIFACT_HOME_REQUIRES_SIGN_IN = raw;
      expect(policy.homeRequiresSignIn).toBe(false);
    }
    process.env.ARTIFACT_HOME_REQUIRES_SIGN_IN = " ON ";
    expect(policy.homeRequiresSignIn).toBe(true);
  });

  it("rejects values other than on / off from the console", async () => {
    await expect(updateSettings({ homeRequiresSignIn: "maybe" }, "usr_admin")).rejects.toThrow(/homeRequiresSignIn/);
  });
});

describe("homeSignInRequired", () => {
  it("is false for everyone while the setting is off", async () => {
    expect(await homeSignInRequired(req())).toBe(false);
  });

  it("gates anonymous visitors and lets a signed-in account through when on", async () => {
    process.env.ARTIFACT_HOME_REQUIRES_SIGN_IN = "on";
    expect(await homeSignInRequired(req())).toBe(true);
    expect(await homeSignInRequired(req({ cookie: "__Host-ah_anon=anon_x" }))).toBe(true); // an anonymous browser id is not an account
    const user = await upsertUser({ authProvider: "t", providerSubject: "home", email: "home@example.net", emailVerified: true });
    const { cookie } = await mintSession(req(), user.id);
    expect(await homeSignInRequired(req({ cookie: cookie.split(";")[0] }))).toBe(false);
  });
});

describe("boot report", () => {
  it("reports the gate, and warns when it is on but nobody can sign in", () => {
    process.env.ARTIFACT_HOME_REQUIRES_SIGN_IN = "on";
    const off = describeRuntime();
    expect(off.lines.some((l) => l.includes("home page: sign-in required"))).toBe(true);
    expect(off.warnings.some((w) => w.includes("ARTIFACT_HOME_REQUIRES_SIGN_IN") && w.includes("OIDC"))).toBe(true);

    process.env.ARTIFACT_OIDC_ISSUER = "https://accounts.google.com";
    process.env.ARTIFACT_OIDC_CLIENT_ID = "id";
    process.env.ARTIFACT_OIDC_CLIENT_SECRET = "secret";
    const on = describeRuntime();
    expect(on.warnings.some((w) => w.includes("ARTIFACT_HOME_REQUIRES_SIGN_IN"))).toBe(false);
  });
});
