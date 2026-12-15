// CodeQL #12, CRED2 RED (verdict 7715917828), clause 3: SELFHOST.md operator guidance for main-link
// passcodes must match the corrected release. Static documentation contract (text inspection only):
// it checks that required statements are present and that statements contradicted by the code or by
// the tests are gone. It does not judge wording beyond that.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const doc = readFileSync("SELFHOST.md", "utf8").replace(/\r\n/g, "\n");
const start = doc.indexOf("### Main-link passcode keys");
const end = doc.indexOf("\n### ", start + 1);
const section = doc.slice(start, end === -1 ? undefined : end);
const paragraphs = section.split(/\n\s*\n/).map(p => p.replace(/\s+/g, " "));
const anyParagraph = (...patterns: RegExp[]) => paragraphs.some(p => patterns.every(r => r.test(p)));

describe("SELFHOST.md: main-link passcode guidance", () => {
  it("control: the section exists", () => {
    expect(start).toBeGreaterThan(-1);
    expect(section.length).toBeGreaterThan(500);
  });

  it("states that an unreadable saved passcode stops the upgrade at startup, changes nothing, and is retried after repair", () => {
    expect(anyParagraph(/unreadable|cannot be (read|decrypted|opened)|can't be (read|decrypted)/i, /\bstop|\bhalt|refuses? to start|does not start/i,
      /nothing (is|was) changed|unchanged|rolls? back|left as (it|they) (is|was|were)/i, /retr(y|ied)|start again|next start/i)).toBe(true);
  });

  it("does not describe unreadable rows as skipped while the upgrade completes", () => {
    expect(section).not.toMatch(/could not be decrypted and (were|are) left unchanged/i);
    expect(section).not.toMatch(/(skip|skipped|skips) (unreadable|rows that cannot)/i);
  });

  it("states that the upgrade retires the unkeyed passcode verifier as well as the stored key", () => {
    expect(anyParagraph(/passcode_hash|verifier|unkeyed hash|passcode hash/i, /drop|remov|retir|delet/i)).toBe(true);
    expect(anyParagraph(/main_passcode_secret/, /drop|retir/i)).toBe(true);
  });

  it("describes the manager view's refusal under a missing or non-matching recovery key", () => {
    // Reset is not prescribed here: CRED2 found a permission-gated reset (no revision needed) is
    // reachable through the API under a non-matching key; whether the sharing panel can reach it is
    // a separate question. The guidance must at least say the view itself refuses.
    expect(anyParagraph(/(new|non-matching|different|changed|wrong) recovery key|recovery key (is )?(missing|changed|does not match)/i,
      /503|passcode_keys_unavailable|unavailable|refus/i, /manager|sharing panel/i)).toBe(true);
  });

  it("states there is no grace for the previous release's admission, including passcode-backed previews", () => {
    expect(section).toMatch(/no grace period/i);
    expect(section, "stale: passcode-backed preview grants are refused at once, not left to expire").not.toMatch(/expire on their normal 30-minute lifetime/i);
    expect(anyParagraph(/preview/i, /refus|not accepted|end|stop/i, /upgrade|cookie key|key change/i)).toBe(true);
  });

  it("states backup, restore and rollback limits that match the evidence", () => {
    expect(section).toMatch(/Do not roll the application back/);
    expect(section).toMatch(/restore a pre-upgrade database snapshot only under the new release/i);
    expect(section, "stale: snapshot restore now has dedicated tests").not.toMatch(/snapshot restore or rollback have no dedicated test yet/i);
    expect(section, "the passcode keys are kept apart from database backups").toMatch(/make backup` does not copy `\.env`/);
  });
});
