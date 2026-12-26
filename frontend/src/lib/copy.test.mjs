import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { copyText } from "./copy.ts";

const HASH = "3f".repeat(32);

describe("copyText", () => {
  it("writes the exact value and reports success", async () => {
    const written = [];
    assert.equal(await copyText(HASH, { writeText: async (text) => void written.push(text) }), true);
    assert.deepEqual(written, [HASH]);
  });

  it("reports failure when the browser refuses the write", async () => {
    const refuse = async () => {
      throw new DOMException("denied", "NotAllowedError");
    };
    assert.equal(await copyText(HASH, { writeText: refuse }), false);
  });

  it("reports failure when there is no clipboard", async () => {
    assert.equal(await copyText(HASH, undefined), false);
  });
});
