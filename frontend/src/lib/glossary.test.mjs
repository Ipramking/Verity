import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { glossary, GLOSSARY_ANCHORS } from "./glossary.ts";

// Placeholders with no digits, so any digit in the text is a hard-coded number.
const VALUES = {
  agentBond: "<agent-bond>",
  challengerBond: "<challenger-bond>",
  window: "<window>",
  minStake: "<min-stake>",
  quorum: "<quorum>",
  supermajority: "<supermajority>",
  challengerShare: "<challenger-share>",
  reexecutorSlash: "<reexecutor-slash>",
};

const sections = glossary(VALUES);
const terms = sections.flatMap((s) => s.terms);
const allText = sections.flatMap((s) => [s.title, s.note ?? "", ...s.terms.flatMap((t) => [t.term, t.definition])]);

describe("glossary", () => {
  it("covers the terms the dashboard uses, each with its own anchor", () => {
    const required = [
      "bond",
      "challenge-window",
      "re-executor",
      "quorum",
      "slashed",
      "verified-by-default",
      "expired-unverified",
      "attestation",
      "task-program",
      "image-id",
      "proof-of-re-execution",
      "verifier-contract",
      "challenge",
    ];
    const ids = terms.map((t) => t.id);
    for (const id of required) assert.ok(ids.includes(id), `missing ${id}`);
    assert.equal(new Set(ids).size, ids.length, "anchors are unique");
    for (const id of ids) assert.match(id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${id} is a clean anchor`);
    for (const t of terms) {
      assert.ok(t.term.length > 0 && t.definition.length > 0, `${t.id} has a term and a definition`);
    }
  });

  it("anchors other pages link to exist", () => {
    const ids = new Set(terms.map((t) => t.id));
    for (const anchor of Object.values(GLOSSARY_ANCHORS)) assert.ok(ids.has(anchor), `no entry for #${anchor}`);
  });

  it("holds no number of its own: every number comes from the config", () => {
    for (const text of allText) {
      // "v1" and "v2" name EscrowGate versions, not deployment values.
      const stray = text.replace(/\bv[12]\b/g, "").match(/\d/);
      assert.equal(stray, null, `hard-coded number in: ${text}`);
    }
  });

  it("uses every config value it is given", () => {
    const joined = allText.join("\n");
    for (const [key, placeholder] of Object.entries(VALUES)) {
      assert.ok(joined.includes(placeholder), `${key} is never shown`);
    }
  });

  it("says a proof covers the computation, not the input data", () => {
    const proof = terms.find((t) => t.id === "proof-of-re-execution");
    assert.match(proof.definition, /covers the computation, not the input data/);
  });

  it("does not claim the deployment accepts proofs", () => {
    const v2 = sections.find((s) => s.title.includes("v2"));
    assert.match(v2.note, /v1 produces and accepts no proofs/);
    const challenge = terms.find((t) => t.id === "challenge");
    assert.match(challenge.definition, /where the gate accepts proofs/);
  });
});
