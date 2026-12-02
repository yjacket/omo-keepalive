import assert from "node:assert/strict";
import test from "node:test";
import { cells } from "../extension/panel.mjs";

test("cell widths count grapheme clusters as terminal cells", () => {
  assert.equal(cells("❤️‍🔥"), 2);
  assert.equal(cells("🩵"), 2);
  assert.equal(cells("한"), 2);
  assert.equal(cells("a"), 1);
  assert.equal(cells("⏸"), 1);
});
