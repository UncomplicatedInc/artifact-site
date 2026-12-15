// CodeQL #12, CRED2 RED (verdict 7715917828), clause 2: no grace for the previous release's main-link
// admission after cutover, and rollback fails closed under the corrected release.
//
// The safety fence forbids minting, presenting or replaying a previous-release admission cookie,
// and running the previous release. So this file holds:
//  - static controls (inert source inspection, labelled "static"): the candidate's admission
//    trusts only the operator cookie key; nothing at runtime reads the stored key; the candidate's
//    0024 is byte-identical to the previous release's, its runner still skips recorded migrations,
//    and 0025 drops exactly what the previous release depends on. Facts about the previous release
//    (bb8a5f5: key only from `main_passcode_secret`, created only after a read; unlocks checked only
//    against `passcode_hash`) come from the pinned record in test/fixtures/previous-release-passcode.ts.
//    This file never reads Git history (CI checks out at depth one); the record is verified against
//    Git by the opt-in check in test/history/;
//  - behavioural store invariants (real SQLite, and real disposable PostgreSQL when
//    ARTIFACT_DATABASE_URL is set): after the corrected upgrade, the stored key table and the
//    verifier column are gone, 0024 stays recorded with the previous release's own checksum (so a
//    rolled-back start does not recreate the table), and the stored key cannot come back.
// Together: a previous-release start on a migrated store finds neither its key nor its verifier, so
// its passcode paths fail instead of admitting, and it cannot mint a new stored key.
// Passcode-backed preview after cutover is covered behaviourally by
// test/main-passcode-preview-grace.test.ts (inert grant records at the validation seam).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDbForTests, createId, rbacQuery, upsertUser } from "@/lib/db";
import { createSite } from "@/lib/sites";
import { mintSession } from "@/lib/session";
import { statements as mainPasscodes0024 } from "@/lib/migrations/0024-main-passcodes";
import { statements as recoveryKey0025 } from "@/lib/migrations/0025-main-passcode-recovery-key";
import { PUT } from "@/app/api/sites/[slug]/main-sharing/route";
import { PREVIOUS_FACTS, PREVIOUS_FILE_SHA256, PREVIOUS_RELEASE } from "./fixtures/previous-release-passcode";

const pgBaseUrl = process.env.ARTIFACT_DATABASE_URL?.startsWith("postgres") ? process.env.ARTIFACT_DATABASE_URL : undefined;
const origin = "https://passcode-cutover.test";
const synthetic = () => randomBytes(32).toString("hex");
const current = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? sourceFiles(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
});

describe("static: candidate admission trusts only the operator keys", () => {
  it("no runtime module reads or creates the stored key table (only the 0024 and 0025 migrations name it)", () => {
    const hits = sourceFiles("src").filter(f => readFileSync(f, "utf8").includes("main_passcode_secret")).map(f => f.replaceAll("\\", "/")).sort();
    expect(hits).toEqual(["src/lib/migrations/0024-main-passcodes.ts", "src/lib/migrations/0025-main-passcode-recovery-key.ts"]);
  });
  it("the admission proof is keyed only by the operator cookie key", () => {
    const source = readFileSync("src/lib/main-passcode.ts", "utf8");
    expect(source).toMatch(/function proof\(cookieKey: Buffer/);
    expect(source).toMatch(/cookieKey = mainPasscodeKeys\(\)\.cookie/);
    expect(source).not.toMatch(/randomBytes\(32\)/);
  });
});

describe(`static: the cutover removes what the previous release (${PREVIOUS_RELEASE.short}) depends on`, () => {
  it("pinned record: the previous release reads its key only from main_passcode_secret, creates one only after that read, and checks unlocks only against passcode_hash", () => {
    expect(PREVIOUS_FACTS.keyRead).toMatch(/^SELECT secret FROM main_passcode_secret\b/);
    expect(PREVIOUS_FACTS.keyCreate).toMatch(/^INSERT INTO main_passcode_secret\b/);
    expect(PREVIOUS_FACTS.readsOperatorKeys).toBe(false);
    expect(PREVIOUS_FACTS.verifierRead).toContain("passcode_hash");
    expect(PREVIOUS_FACTS.unlockCompare).toContain("code.passcode_hash");
  });
  it("migration 0025 drops exactly the key table and verifier column the previous release depends on", () => {
    expect(recoveryKey0025).toContain("DROP TABLE IF EXISTS main_passcode_secret");
    expect(recoveryKey0025).toContain("ALTER TABLE main_link_passcodes DROP COLUMN passcode_hash");
  });
  it("migration 0024 is byte-identical to the previous release's, so its recorded checksum is the previous release's", () => {
    expect(sha256(current("src/lib/migrations/0024-main-passcodes.ts"))).toBe(PREVIOUS_FILE_SHA256["src/lib/migrations/0024-main-passcodes.ts"]);
    expect(current("src/lib/migrations/0024-main-passcodes.ts")).toContain("CREATE TABLE IF NOT EXISTS main_passcode_secret");
    expect(PREVIOUS_FACTS.keyTableFiles, "pinned: the previous release creates the table only through 0024 and its passcode module").toContain("src/lib/migrations/0024-main-passcodes.ts");
  });
  it("the migration runner still skips a recorded migration whose checksum matches (as the previous release's did)", () => {
    expect(current("src/lib/migrations/index.ts")).toMatch(PREVIOUS_FACTS.runnerSkipsRecorded);
  });
});

const owned: Array<() => Promise<void>> = [];
afterEach(async () => {
  await closeDbForTests();
  vi.unstubAllEnvs();
  for (const dispose of owned.splice(0).reverse()) await dispose();
});
async function disposable(dialect: "sqlite" | "postgres") {
  await closeDbForTests();
  if (dialect === "postgres") {
    const schema = `cut_${randomUUID().replaceAll("-", "")}`;
    const admin = new pg.Pool({ connectionString: pgBaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    owned.push(async () => { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await admin.end(); });
    const url = new URL(pgBaseUrl!); url.searchParams.set("options", `-c search_path=${schema}`);
    vi.stubEnv("ARTIFACT_DB_DRIVER", "postgres");
    vi.stubEnv("ARTIFACT_DATABASE_URL", url.toString());
  } else {
    const dir = `.data/cut-${randomUUID()}`;
    owned.push(async () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows may still hold the file */ } });
    vi.stubEnv("ARTIFACT_DB_DRIVER", "sqlite");
    vi.stubEnv("ARTIFACT_DATA_DIR", dir);
  }
  vi.stubEnv("ARTIFACT_PASSCODE_RECOVERY_KEY", synthetic());
  vi.stubEnv("ARTIFACT_PASSCODE_COOKIE_KEY", synthetic());
  vi.stubEnv("ARTIFACT_MODERATION", "off");
}
async function catalog(dialect: "sqlite" | "postgres") {
  const table = dialect === "sqlite"
    ? (await rbacQuery("SELECT name FROM sqlite_master WHERE type='table' AND name='main_passcode_secret'")).length > 0
    : Boolean((await rbacQuery("SELECT to_regclass('main_passcode_secret') IS NOT NULL AS p"))[0].p);
  const column = dialect === "sqlite"
    ? (await rbacQuery("SELECT name FROM pragma_table_info('main_link_passcodes') WHERE name='passcode_hash'")).length > 0
    : (await rbacQuery("SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='main_link_passcodes' AND column_name='passcode_hash'")).length > 0;
  return { table, column };
}

for (const dialect of ["sqlite", "postgres"] as const) {
  describe.skipIf(dialect === "postgres" && !pgBaseUrl)(`${dialect}: store state after the corrected upgrade (behavioural)`, () => {
    it("a migrated store holds neither the stored key nor the verifier, keeps 0024 recorded with the previous checksum, and stays so across restarts", async () => {
      await disposable(dialect);
      const owner = await upsertUser({ authProvider: "main-code", providerSubject: createId("owner") });
      const cookie = (await mintSession(new Request(origin), owner.id)).cookie;
      const { site } = await createSite({ mode: "paste", html: "<h1>Protected</h1>" }, { ownerId: owner.id });
      const put = await PUT(new Request(`${origin}/api/sites/${site.slug}/main-sharing`, { method: "PUT", headers: { origin, cookie, "content-type": "application/json" },
        body: JSON.stringify({ action: "custom", policy: { audience: "passcode", comments: true } }) }), { params: Promise.resolve({ slug: site.slug }) });
      expect(put.status).toBe(200);
      const expected0024 = createHash("sha256").update(mainPasscodes0024.join("\n")).digest("hex");
      for (let start = 0; start < 3; start++) {
        expect(await catalog(dialect), `start ${start}: no stored key table, no verifier column`).toEqual({ table: false, column: false });
        const [row] = await rbacQuery("SELECT checksum FROM schema_migrations WHERE id='0024-main-passcodes'");
        expect(String(row.checksum), "0024 recorded with the previous release's checksum, so it is never re-run").toBe(expected0024);
        expect((await rbacQuery("SELECT id FROM schema_migrations WHERE id='0025-main-passcode-recovery-key'")).length).toBe(1);
        await closeDbForTests();
      }
    });
  });
}
