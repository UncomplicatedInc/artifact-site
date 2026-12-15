// Pinned record of the previous release's main-link passcode code, for tests that must not read Git
// history (CI checks out at depth one, where that commit is absent).
//
// Each value was taken from the commit below. Default tests compare the current tree against this
// record; they never read Git. The opt-in check `test/history/previous-release-passcode.history.ts`
// verifies the record against Git when the commit is present locally:
//   npx vitest run --config test/history/vitest.history.config.ts
// It needs the commit in the local object store and never fetches it.
export const PREVIOUS_RELEASE = {
  commit: "bb8a5f559b8e18f05867d73c4a9084e8a3a48249",
  short: "bb8a5f5",
} as const;

/** SHA-256 of each file's content (LF line endings) at the previous release. */
export const PREVIOUS_FILE_SHA256 = {
  "src/lib/main-passcode.ts": "4aae5e4b2439a044d75774de6fdcf4e364caf5fa926d887908638f4cf8561771",
  "src/app/api/sites/[slug]/main-sharing/unlock/route.ts": "533ff805bdcebfff6b662d2ce11d879cc337bf62041636aafc95ec0cecf2f6e4",
  "src/lib/migrations/index.ts": "e7900a332869632c0a41c80d83f3f909c0587027aef913c01753db3b3846e488",
  "src/lib/migrations/0024-main-passcodes.ts": "9ac36d86ca2e1c980c4ab5d75261c82e7dc588cd81abb06b5584635102733ee6",
} as const;

/** Exact source excerpts and facts at the previous release (verified by the opt-in check). */
export const PREVIOUS_FACTS = {
  /** src/lib/main-passcode.ts: its only key source, read before any creation. */
  keyRead: "SELECT secret FROM main_passcode_secret WHERE id='active'",
  /** src/lib/main-passcode.ts: creates a stored key only after the read above. */
  keyCreate: "INSERT INTO main_passcode_secret(id,secret) VALUES('active',$1) ON CONFLICT(id) DO NOTHING",
  /** src/lib/main-passcode.ts names no ARTIFACT_PASSCODE_RECOVERY_KEY or ARTIFACT_PASSCODE_COOKIE_KEY. */
  readsOperatorKeys: false,
  /** src/lib/main-passcode.ts: loads the unkeyed verifier with the passcode record. */
  verifierRead: "SELECT id,ciphertext,passcode_hash FROM main_link_passcodes WHERE site_id=$1",
  /** unlock route: the only passcode check, against the unkeyed verifier. */
  unlockCompare: "safeEqual(hashPasscode(passcode), code.passcode_hash)",
  /** The only files under src/ that name main_passcode_secret. */
  keyTableFiles: ["src/lib/main-passcode.ts", "src/lib/migrations/0024-main-passcodes.ts"],
  /** src/lib/migrations/index.ts: a recorded migration with a matching checksum is skipped. */
  runnerSkipsRecorded: /if \(row\) \{\s*if \(row\.checksum !== checksum\)\s*throw new Error\(`Applied migration \$\{id\} was modified`\);\s*continue;/,
} as const;
