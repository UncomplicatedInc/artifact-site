import { expect, it } from "vitest";
import { trimTrailingSlashes } from "../src/base-url.js";

it.each([
  ["", ""],
  ["/", ""],
  ["https://app.example", "https://app.example"],
  ["https://app.example/", "https://app.example"],
  ["https://app.example/artifacts/", "https://app.example/artifacts"],
  ["https://app.example/artifacts//", "https://app.example/artifacts"],
  ["https://app.example/team/artifacts", "https://app.example/team/artifacts"],
])("trims trailing slashes from %j to %j", (value, expected) => {
  expect(trimTrailingSlashes(value)).toBe(expected);
});
