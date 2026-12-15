// CodeQL #12, slice 1 (RED): key readiness contract for main-link passcodes.
//
// Approved design: manager recovery (the viewable passcode) and admission-cookie signing each use
// their own operator-supplied key from the environment, never a secret the application generates
// and stores beside the ciphertext it protects. A missing, malformed or reused key fails closed.
//
// Contract under test (module does not exist yet; every case imports it lazily so each case fails
// on its own instead of the whole file failing to load):
//   src/lib/main-passcode-keys.ts
//     MAIN_PASSCODE_KEY_ENV = { recovery: "ARTIFACT_PASSCODE_RECOVERY_KEY", cookie: "ARTIFACT_PASSCODE_COOKIE_KEY" }
//     mainPasscodeKeyReadiness(): { ready: boolean; problems: { variable: string; reason: "missing" | "malformed" | "reused" }[] }
//     mainPasscodeKeys(): { recovery: Buffer; cookie: Buffer }   // throws MainPasscodeKeysUnavailableError
//     MainPasscodeKeysUnavailableError: Error with statusCode 503 and code "passcode_keys_unavailable"
// Key format: exactly 64 hexadecimal characters (32 bytes), surrounding whitespace ignored.
//
// All key material below is synthetic and generated per run.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const RECOVERY = "ARTIFACT_PASSCODE_RECOVERY_KEY";
const COOKIE = "ARTIFACT_PASSCODE_COOKIE_KEY";
const keysModule = () => import("@/lib/main-passcode-keys");
const synthetic = () => randomBytes(32).toString("hex");

afterEach(() => { vi.unstubAllEnvs(); });

function setKeys(recovery: string | undefined, cookie: string | undefined) {
  vi.stubEnv(RECOVERY, recovery as string);
  vi.stubEnv(COOKIE, cookie as string);
}

describe("main passcode key readiness", () => {
  it("names the two environment variables it reads", async () => {
    const { MAIN_PASSCODE_KEY_ENV } = await keysModule();
    expect(MAIN_PASSCODE_KEY_ENV).toEqual({ recovery: RECOVERY, cookie: COOKIE });
  });

  it("is ready with two distinct well-formed keys and returns them as 32-byte buffers", async () => {
    const recovery = synthetic(), cookie = synthetic();
    setKeys(` ${recovery}\n`, cookie);
    const { mainPasscodeKeyReadiness, mainPasscodeKeys } = await keysModule();
    expect(mainPasscodeKeyReadiness()).toEqual({ ready: true, problems: [] });
    const keys = mainPasscodeKeys();
    expect(keys.recovery).toEqual(Buffer.from(recovery, "hex"));
    expect(keys.cookie).toEqual(Buffer.from(cookie, "hex"));
  });

  it.each([
    ["both missing", undefined, undefined, [[RECOVERY, "missing"], [COOKIE, "missing"]]],
    ["recovery missing", undefined, "cookie", [[RECOVERY, "missing"]]],
    ["cookie missing", "recovery", undefined, [[COOKIE, "missing"]]],
    ["recovery blank", "   ", "cookie", [[RECOVERY, "missing"]]],
  ] as const)("fails closed when %s", async (_label, recovery, cookie, expected) => {
    setKeys(recovery === "recovery" ? synthetic() : recovery, cookie === "cookie" ? synthetic() : cookie);
    const { mainPasscodeKeyReadiness, mainPasscodeKeys, MainPasscodeKeysUnavailableError } = await keysModule();
    const readiness = mainPasscodeKeyReadiness();
    expect(readiness.ready).toBe(false);
    expect(readiness.problems.map(p => [p.variable, p.reason])).toEqual(expected);
    expect(() => mainPasscodeKeys()).toThrow(MainPasscodeKeysUnavailableError);
  });

  it.each([
    ["too short", synthetic().slice(0, 62)],
    ["too long", synthetic() + "00"],
    ["not hex", "z".repeat(64)],
    ["base64 of 32 bytes", randomBytes(32).toString("base64")],
    ["a low-entropy word", "changeme"],
  ])("rejects a recovery key that is %s", async (_label, value) => {
    setKeys(value, synthetic());
    const { mainPasscodeKeyReadiness, mainPasscodeKeys } = await keysModule();
    expect(mainPasscodeKeyReadiness().problems).toEqual([{ variable: RECOVERY, reason: "malformed" }]);
    expect(() => mainPasscodeKeys()).toThrow();
  });

  it("rejects a malformed cookie key", async () => {
    setKeys(synthetic(), "not-a-key");
    const { mainPasscodeKeyReadiness } = await keysModule();
    expect(mainPasscodeKeyReadiness().problems).toEqual([{ variable: COOKIE, reason: "malformed" }]);
  });

  it("refuses to use one key for both recovery and cookie signing (case-insensitive)", async () => {
    const shared = synthetic();
    setKeys(shared.toUpperCase(), shared);
    const { mainPasscodeKeyReadiness, mainPasscodeKeys } = await keysModule();
    const readiness = mainPasscodeKeyReadiness();
    expect(readiness.ready).toBe(false);
    expect(readiness.problems).toContainEqual({ variable: COOKIE, reason: "reused" });
    expect(() => mainPasscodeKeys()).toThrow();
  });

  it("refuses a passcode key that reuses the preview signing seed", async () => {
    const seed = synthetic();
    vi.stubEnv("PREVIEW_SIGNING_SECRET", seed);
    setKeys(seed, synthetic());
    const { mainPasscodeKeyReadiness } = await keysModule();
    expect(mainPasscodeKeyReadiness().problems).toContainEqual({ variable: RECOVERY, reason: "reused" });
  });

  it("never echoes key material in readiness reports or errors", async () => {
    const recovery = synthetic(), cookieLike = synthetic().slice(0, 40);
    setKeys(recovery, cookieLike);
    const { mainPasscodeKeyReadiness, mainPasscodeKeys } = await keysModule();
    const report = JSON.stringify(mainPasscodeKeyReadiness());
    expect(report).not.toContain(recovery);
    expect(report).not.toContain(cookieLike);
    let message = "";
    try { mainPasscodeKeys(); } catch (error) { message = `${(error as Error).message} ${JSON.stringify(error)}`; }
    expect(message).toMatch(/ARTIFACT_PASSCODE_COOKIE_KEY/);
    expect(message).not.toContain(recovery);
    expect(message).not.toContain(cookieLike);
  });

  it("maps unavailability to 503 passcode_keys_unavailable for API callers", async () => {
    setKeys(undefined, undefined);
    const { mainPasscodeKeys } = await keysModule();
    let caught: unknown;
    try { mainPasscodeKeys(); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ statusCode: 503, code: "passcode_keys_unavailable" });
  });

  it("reads the environment on every call, so a removed key stops working without a restart", async () => {
    setKeys(synthetic(), synthetic());
    const { mainPasscodeKeys } = await keysModule();
    expect(() => mainPasscodeKeys()).not.toThrow();
    vi.stubEnv(COOKIE, "");
    expect(() => mainPasscodeKeys()).toThrow();
  });
});

// CONTRIBUTING.md: "New settings get: a getter in src/lib/config.ts, a line in .env.example, a check
// in scripts/deploy/doctor.sh if misconfiguration would be silent, and a mention in SELFHOST.md."
describe("main passcode key configuration contract", () => {
  const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
  it.each([".env.example", "scripts/deploy/doctor.sh", "SELFHOST.md", "src/lib/config.ts"])(
    "%s declares both passcode keys",
    file => {
      const text = read(file);
      expect(text).toContain(RECOVERY);
      expect(text).toContain(COOKIE);
    },
  );
  it(".env.example leaves both keys empty rather than shipping sample material", () => {
    const text = read(".env.example");
    expect(text).toMatch(new RegExp(`^${RECOVERY}=$`, "m"));
    expect(text).toMatch(new RegExp(`^${COOKIE}=$`, "m"));
  });
});
