import "server-only";
import { config } from "@/lib/config";

// Main-link passcodes use two operator-managed keys, both supplied through the environment and
// never generated or stored by the application:
//   - the recovery key encrypts the passcode so a manager can view it again;
//   - the cookie key signs the admission cookie a visitor receives after unlocking.
// They are kept separate so that changing one cannot affect the other, and neither may reuse the
// configured preview signing seed (PREVIEW_SIGNING_SECRET). A missing, malformed or shared key
// fails closed: passcode features refuse to work rather than fall back to another key.
export const MAIN_PASSCODE_KEY_ENV = {
  recovery: "ARTIFACT_PASSCODE_RECOVERY_KEY",
  cookie: "ARTIFACT_PASSCODE_COOKIE_KEY",
} as const;

export type MainPasscodeKeyProblem = {
  variable: (typeof MAIN_PASSCODE_KEY_ENV)[keyof typeof MAIN_PASSCODE_KEY_ENV];
  /** "mismatched": configured and well-formed, but it does not open the stored passcode. */
  reason: "missing" | "malformed" | "reused" | "mismatched";
};

export class MainPasscodeKeysUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = "passcode_keys_unavailable";
  /** Names the variables at fault for logs and operators; never key values. Not sent to clients. */
  readonly problems: MainPasscodeKeyProblem[];
  constructor(problems: MainPasscodeKeyProblem[]) {
    super("Passcode protection is unavailable until the server's passcode keys are configured");
    this.name = "MainPasscodeKeysUnavailableError";
    this.problems = problems;
  }
}

const KEY_FORMAT = /^[0-9a-fA-F]{64}$/;

function inspect() {
  const values = { recovery: config.passcodeRecoveryKey, cookie: config.passcodeCookieKey };
  const problems: MainPasscodeKeyProblem[] = [];
  for (const role of ["recovery", "cookie"] as const) {
    const value = values[role];
    if (!value) problems.push({ variable: MAIN_PASSCODE_KEY_ENV[role], reason: "missing" });
    else if (!KEY_FORMAT.test(value)) problems.push({ variable: MAIN_PASSCODE_KEY_ENV[role], reason: "malformed" });
  }
  if (!problems.length && values.recovery.toLowerCase() === values.cookie.toLowerCase())
    problems.push({ variable: MAIN_PASSCODE_KEY_ENV.cookie, reason: "reused" });
  // Separation from the preview signing seed compares configured inputs only: the preview key the
  // database actually holds is never read here.
  const previewSeed = config.previewSigningSecret.toLowerCase();
  if (previewSeed)
    for (const role of ["recovery", "cookie"] as const)
      if (values[role] && values[role].toLowerCase() === previewSeed)
        problems.push({ variable: MAIN_PASSCODE_KEY_ENV[role], reason: "reused" });
  return { values, problems };
}

/** Whether passcode features can run. Reports variable names and reasons only. */
export function mainPasscodeKeyReadiness(): { ready: boolean; problems: MainPasscodeKeyProblem[] } {
  const { problems } = inspect();
  return { ready: problems.length === 0, problems };
}

/** Both keys as 32-byte buffers, read fresh on every call. Throws when either is unusable. */
export function mainPasscodeKeys(): { recovery: Buffer; cookie: Buffer } {
  const { values, problems } = inspect();
  if (problems.length) throw new MainPasscodeKeysUnavailableError(problems);
  return { recovery: Buffer.from(values.recovery, "hex"), cookie: Buffer.from(values.cookie, "hex") };
}
