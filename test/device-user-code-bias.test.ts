// CodeQL #19: createUserCode must not map random bytes onto its 30-letter alphabet with `byte % 30`.
// 256 is not a multiple of 30, so bytes 240..255 wrap onto the first 16 letters and make them more
// likely than the rest. An unbiased pick rejects those tail bytes (or uses crypto.randomInt).
//
// Deterministic, not statistical: the random source is pinned. It first yields only tail bytes
// (240, which `% 30` maps to "A"), then only byte 1 ("B"); randomInt is pinned to 1 ("B") as well.
// So every unbiased implementation returns "BBBB-BBBB", and the biased one returns "AAAA-AAAA".
import { afterEach, describe, expect, it, vi } from "vitest";

const TAIL_BYTE = 240; // first byte past the largest multiple of 30 that fits in a byte (8 * 30)
const tail = { remaining: 0 };

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    randomBytes: (size: number) => {
      const out = Buffer.alloc(size);
      for (let i = 0; i < size; i++) {
        out[i] = tail.remaining > 0 ? TAIL_BYTE : 1;
        if (tail.remaining > 0) tail.remaining--;
      }
      return out;
    },
    randomInt: () => 1,
  };
});

afterEach(() => {
  tail.remaining = 0;
});

describe("createUserCode", () => {
  it("never maps a tail byte (240..255) onto the alphabet with a biased modulo", async () => {
    tail.remaining = 8;
    const { createUserCode } = await import("@/lib/publish-token");
    expect(createUserCode()).toBe("BBBB-BBBB");
  });
});
