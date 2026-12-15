// Opt-in historical comparison (see vitest.history.config.ts): checks that the pinned record in
// test/fixtures/previous-release-passcode.ts matches the previous release in Git. Reads the local
// object store only; if the commit is absent it fails with the prerequisite, and never fetches.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { PREVIOUS_FACTS, PREVIOUS_FILE_SHA256, PREVIOUS_RELEASE } from "../fixtures/previous-release-passcode";

const git = (...args: string[]) => spawnSync("git", ["--no-optional-locks", ...args], { encoding: "utf8" });
const present = git("cat-file", "-e", `${PREVIOUS_RELEASE.commit}^{commit}`).status === 0;
const show = (file: string) => {
  const r = git("show", `${PREVIOUS_RELEASE.commit}:${file}`);
  if (r.status !== 0) throw new Error(`git show failed for ${file}: ${r.stderr.trim()}`);
  return r.stdout;
};

describe(`previous release ${PREVIOUS_RELEASE.short}: pinned record matches Git`, () => {
  it("prerequisite: the commit is in the local object store (this check never fetches)", () => {
    expect(present, `commit ${PREVIOUS_RELEASE.commit} is not available locally; use a full clone or fetch it yourself, then rerun`).toBe(true);
  });
  it.skipIf(!present)("file hashes match", () => {
    for (const [file, sha] of Object.entries(PREVIOUS_FILE_SHA256))
      expect(createHash("sha256").update(show(file)).digest("hex"), file).toBe(sha);
  });
  it.skipIf(!present)("excerpts and facts match", () => {
    const passcode = show("src/lib/main-passcode.ts");
    const read = passcode.indexOf(PREVIOUS_FACTS.keyRead), create = passcode.indexOf(PREVIOUS_FACTS.keyCreate);
    expect(read).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(read);
    expect(/ARTIFACT_PASSCODE_(RECOVERY|COOKIE)_KEY/.test(passcode)).toBe(PREVIOUS_FACTS.readsOperatorKeys);
    expect(passcode).toContain(PREVIOUS_FACTS.verifierRead);
    expect(show("src/app/api/sites/[slug]/main-sharing/unlock/route.ts")).toContain(PREVIOUS_FACTS.unlockCompare);
    expect(show("src/lib/migrations/index.ts")).toMatch(PREVIOUS_FACTS.runnerSkipsRecorded);
    const named = git("grep", "-l", "main_passcode_secret", PREVIOUS_RELEASE.commit, "--", "src");
    expect(named.status).toBe(0);
    expect(named.stdout.trim().split("\n").map(l => l.replace(`${PREVIOUS_RELEASE.commit}:`, "")).sort()).toEqual([...PREVIOUS_FACTS.keyTableFiles].sort());
  });
});
