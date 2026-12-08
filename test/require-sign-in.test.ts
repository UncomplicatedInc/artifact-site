// "Require sign-in" and the branding settings.
//
// requireSignIn: an opt-in lockdown of the application's own pages (home, Explore, My artifacts,
// the agent guide…) for visitors without an account session. It is presentation and discovery
// only — creation is still decided by the create policy, and shared links (/s, /v) stay readable
// without an account — so these tests pin the setting, the per-request decision, what crawlers
// are told, and the boot report.
//
// Branding: operator-chosen name, logo and sign-in wording, validated like every console setting
// so a console value can never inject a script URL or control characters into the page chrome.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbForTests, upsertUser, writeSettings } from "@/lib/db";
import { mintSession } from "@/lib/session";
import { describeSettings, GLOBAL_SCOPE, policy, refreshSettings, updateSettings } from "@/lib/settings";
import { describeRuntime } from "@/lib/runtime";
import { signInGateCopy, signInRequired } from "@/lib/sign-in-gate";
import { branding, brandText, DEFAULT_BRAND_NAME } from "@/lib/branding";

vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "x", "x-forwarded-proto": "https" }) }));
const { default: robots } = await import("@/app/robots");
const { default: sitemap } = await import("@/app/sitemap");

const dirs: string[] = [];
const ENV = ["ARTIFACT_REQUIRE_SIGN_IN", "ARTIFACT_HOME_REQUIRES_SIGN_IN", "ARTIFACT_BRAND_NAME", "ARTIFACT_BRAND_LOGO_URL", "ARTIFACT_SIGN_IN_LABEL", "ARTIFACT_SIGN_IN_TITLE", "ARTIFACT_SIGN_IN_MESSAGE", "ARTIFACT_OIDC_ISSUER", "ARTIFACT_OIDC_CLIENT_ID", "ARTIFACT_OIDC_CLIENT_SECRET", "ARTIFACT_PUBLIC_URL"];

async function resetPostgres(): Promise<void> {
  if (process.env.ARTIFACT_DB_DRIVER !== "postgres") return;
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.ARTIFACT_DATABASE_URL, max: 1 });
  try { await pool.query("TRUNCATE users, sessions, settings, admin_log CASCADE"); }
  catch (error) { if ((error as { code?: string }).code !== "42P01") throw error; }
  finally { await pool.end(); }
}
beforeEach(async () => { await resetPostgres(); const d = mkdtempSync(join(tmpdir(), "signin-gate-")); dirs.push(d); process.env.ARTIFACT_DATA_DIR = d; });
afterEach(async () => { await closeDbForTests(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const k of ["ARTIFACT_DATA_DIR", ...ENV]) delete process.env[k]; });

const req = (headers: Record<string, string> = {}) => new Request("https://x/", { headers: { "x-forwarded-proto": "https", ...headers } });

describe("requireSignIn setting", () => {
  it("defaults to off, follows the environment, and a console value wins", async () => {
    expect(policy.requireSignIn).toBe(false);
    process.env.ARTIFACT_REQUIRE_SIGN_IN = "on";
    expect(policy.requireSignIn).toBe(true);
    await updateSettings({ requireSignIn: "off" }, "usr_admin");
    expect(policy.requireSignIn).toBe(false);
    await updateSettings({ requireSignIn: null }, "usr_admin");
    expect(policy.requireSignIn).toBe(true);
    const view = (await describeSettings()).find((s) => s.key === "requireSignIn")!;
    expect(view).toMatchObject({ kind: "enum", options: ["on", "off"], source: "environment", value: "on", env: "ARTIFACT_REQUIRE_SIGN_IN" });
  });

  it("treats anything but an explicit on as off", () => {
    for (const raw of ["", "off", "yes", "true", "1"]) {
      process.env.ARTIFACT_REQUIRE_SIGN_IN = raw;
      expect(policy.requireSignIn).toBe(false);
    }
    process.env.ARTIFACT_REQUIRE_SIGN_IN = " ON ";
    expect(policy.requireSignIn).toBe(true);
  });

  it("keeps honouring the pre-rename names, so an upgrade cannot silently switch the gate off", async () => {
    // Environment: the old variable is a deprecated alias; the new one wins when both are set.
    process.env.ARTIFACT_HOME_REQUIRES_SIGN_IN = "on";
    expect(policy.requireSignIn).toBe(true);
    expect(describeRuntime().warnings.some((w) => w.includes("ARTIFACT_HOME_REQUIRES_SIGN_IN") && w.includes("ARTIFACT_REQUIRE_SIGN_IN"))).toBe(true);
    process.env.ARTIFACT_REQUIRE_SIGN_IN = "off";
    expect(policy.requireSignIn).toBe(false);
    delete process.env.ARTIFACT_REQUIRE_SIGN_IN;
    delete process.env.ARTIFACT_HOME_REQUIRES_SIGN_IN;

    // Console: a row stored under the old key still applies under the new one…
    await writeSettings(GLOBAL_SCOPE, [{ key: "homeRequiresSignIn", value: JSON.stringify("on") }], "usr_admin", Date.now());
    await refreshSettings();
    expect(policy.requireSignIn).toBe(true);
    // …and "Use environment" removes it, old row included, instead of leaving it to reappear.
    await updateSettings({ requireSignIn: null }, "usr_admin");
    expect(policy.requireSignIn).toBe(false);
    expect((await describeSettings()).find((s) => s.key === "requireSignIn")!.source).toBe("environment");
    // A value saved under the new key supersedes an old row.
    await writeSettings(GLOBAL_SCOPE, [{ key: "homeRequiresSignIn", value: JSON.stringify("on") }], "usr_admin", Date.now());
    await updateSettings({ requireSignIn: "off" }, "usr_admin");
    expect(policy.requireSignIn).toBe(false);
  });

  it("rejects values other than on / off from the console", async () => {
    await expect(updateSettings({ requireSignIn: "maybe" }, "usr_admin")).rejects.toThrow(/requireSignIn/);
  });
});

describe("signInRequired", () => {
  it("is false for everyone while the setting is off", async () => {
    expect(await signInRequired(req())).toBe(false);
  });

  it("gates anonymous visitors and lets a signed-in account through when on", async () => {
    process.env.ARTIFACT_REQUIRE_SIGN_IN = "on";
    expect(await signInRequired(req())).toBe(true);
    expect(await signInRequired(req({ cookie: "__Host-ah_anon=anon_x" }))).toBe(true); // an anonymous browser id is not an account
    const user = await upsertUser({ authProvider: "t", providerSubject: "gate", email: "gate@example.net", emailVerified: true });
    const { cookie } = await mintSession(req(), user.id);
    expect(await signInRequired(req({ cookie: cookie.split(";")[0] }))).toBe(false);
  });
});

describe("crawlers", () => {
  it("are kept out of everything, and given no sitemap entries, while sign-in is required", async () => {
    const open = await robots();
    expect(open.rules).toMatchObject({ allow: ["/", "/explore", "/for-agents"] });
    expect((await sitemap()).length).toBeGreaterThan(0);

    process.env.ARTIFACT_REQUIRE_SIGN_IN = "on";
    const closed = await robots();
    expect(closed.rules).toEqual({ userAgent: "*", disallow: "/" });
    expect(closed.sitemap).toBeUndefined();
    expect(await sitemap()).toEqual([]);
  });
});

describe("branding settings", () => {
  it("defaults to the product name, and follows the environment and the console", async () => {
    expect(branding()).toEqual({ name: DEFAULT_BRAND_NAME, customName: false, logoUrl: "", signInLabel: "" });
    process.env.ARTIFACT_BRAND_NAME = "  Uncomplicated Inc  ";
    process.env.ARTIFACT_SIGN_IN_LABEL = "Sign in with Google (@uncomplicatedinc.com)";
    expect(branding()).toMatchObject({ name: "Uncomplicated Inc", customName: true, signInLabel: "Sign in with Google (@uncomplicatedinc.com)" });
    await updateSettings({ brandName: "Uncomplicated Artifacts" }, "usr_admin");
    expect(branding().name).toBe("Uncomplicated Artifacts");
    const view = (await describeSettings()).find((s) => s.key === "brandName")!;
    expect(view).toMatchObject({ kind: "text", source: "console", env: "ARTIFACT_BRAND_NAME" });
  });

  it("accepts https and same-origin logo addresses only", async () => {
    await updateSettings({ brandLogoUrl: "https://cdn.example.com/logo.svg" }, "usr_admin");
    expect(branding().logoUrl).toBe("https://cdn.example.com/logo.svg");
    await updateSettings({ brandLogoUrl: "/brand/custom.png" }, "usr_admin");
    expect(branding().logoUrl).toBe("/brand/custom.png");
    for (const bad of ["javascript:alert(1)", "http://insecure.example/logo.png", "data:image/png;base64,AAAA", "//evil.example/logo.png", "https://exa mple.com/x.png"]) {
      await expect(updateSettings({ brandLogoUrl: bad }, "usr_admin")).rejects.toThrow(/brandLogoUrl/);
    }
    // An environment value that fails the same rules is ignored rather than rendered.
    await updateSettings({ brandLogoUrl: null }, "usr_admin");
    process.env.ARTIFACT_BRAND_LOGO_URL = "javascript:alert(1)";
    expect(branding().logoUrl).toBe("");
  });

  it("rejects over-long text and control characters", async () => {
    await expect(updateSettings({ brandName: "x".repeat(61) }, "usr_admin")).rejects.toThrow(/brandName/);
    await expect(updateSettings({ brandName: "bad\nname" }, "usr_admin")).rejects.toThrow(/brandName/);
    await expect(updateSettings({ signInLabel: "y".repeat(81) }, "usr_admin")).rejects.toThrow(/signInLabel/);
  });

  it("brandText swaps the product name in titles", async () => {
    expect(brandText("Explore — artifact-site")).toBe("Explore — artifact-site");
    process.env.ARTIFACT_BRAND_NAME = "Uncomplicated Inc";
    expect(brandText("Explore — artifact-site")).toBe("Explore — Uncomplicated Inc");
    expect(brandText("artifact-site — manage your agent’s work")).toBe("Uncomplicated Inc — manage your agent’s work");
    expect(brandText("artifact-site-web is a package")).toBe("artifact-site-web is a package"); // whole word only
  });
});

describe("sign-in prompt wording", () => {
  const t = (s: string) => s; // the identity "translation"; the real one is getT()

  it("keeps the stock heading and message when nothing is set", () => {
    expect(signInGateCopy(t)).toEqual({
      title: "Sign in required",
      message: "Sign in with your company account to upload artifacts and see your work. Shared links still open without an account.",
    });
  });

  it("follows the environment and the console, filling {brand} with the brand name", async () => {
    process.env.ARTIFACT_BRAND_NAME = "Uncomplicated Inc";
    process.env.ARTIFACT_SIGN_IN_TITLE = "Welcome to {brand} Artifacts";
    process.env.ARTIFACT_SIGN_IN_MESSAGE = "If you work at {brand}, please sign in.";
    expect(signInGateCopy(t)).toEqual({ title: "Welcome to Uncomplicated Inc Artifacts", message: "If you work at Uncomplicated Inc, please sign in." });
    await updateSettings({ signInTitle: "Hello from {brand}", signInMessage: "Console wording." }, "usr_admin");
    expect(signInGateCopy(t)).toEqual({ title: "Hello from Uncomplicated Inc", message: "Console wording." });
    // Only the heading is set: the message keeps its stock wording, and vice versa.
    await updateSettings({ signInMessage: null }, "usr_admin");
    delete process.env.ARTIFACT_SIGN_IN_MESSAGE;
    expect(signInGateCopy(t).message).toMatch(/^Sign in with your company account/);
  });

  it("fills {brand} with the product name when no brand is set", () => {
    process.env.ARTIFACT_SIGN_IN_TITLE = "Welcome to {brand}";
    expect(signInGateCopy(t).title).toBe(`Welcome to ${DEFAULT_BRAND_NAME}`);
  });

  it("rejects over-long text and control characters", async () => {
    await expect(updateSettings({ signInTitle: "x".repeat(121) }, "usr_admin")).rejects.toThrow(/signInTitle/);
    await expect(updateSettings({ signInMessage: "y".repeat(601) }, "usr_admin")).rejects.toThrow(/signInMessage/);
    await expect(updateSettings({ signInMessage: "two\nlines" }, "usr_admin")).rejects.toThrow(/signInMessage/);
    process.env.ARTIFACT_SIGN_IN_TITLE = "x".repeat(121); // an invalid environment value is ignored
    expect(signInGateCopy(t).title).toBe("Sign in required");
  });
});

describe("boot report", () => {
  it("reports the gate, and warns when it is on but nobody can sign in", () => {
    process.env.ARTIFACT_REQUIRE_SIGN_IN = "on";
    const off = describeRuntime();
    expect(off.lines.some((l) => l.includes("sign-in required for visitors without an account"))).toBe(true);
    expect(off.warnings.some((w) => w.includes("ARTIFACT_REQUIRE_SIGN_IN") && w.includes("OIDC"))).toBe(true);

    process.env.ARTIFACT_OIDC_ISSUER = "https://accounts.google.com";
    process.env.ARTIFACT_OIDC_CLIENT_ID = "id";
    process.env.ARTIFACT_OIDC_CLIENT_SECRET = "secret";
    const on = describeRuntime();
    expect(on.warnings.some((w) => w.includes("ARTIFACT_REQUIRE_SIGN_IN"))).toBe(false);
  });
});
