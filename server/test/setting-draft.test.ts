/**
 * A setting's field after a save it sent succeeds (client/lib/setting-draft.ts): typing again while the save was on
 * its way keeps that newer draft, and the field open with it — a secret's too, which would otherwise fold back to
 * "Replace" and hide what was typed.
 */
import { describe, expect, test } from "bun:test";
import { afterSave, pairedSave } from "../client/lib/setting-draft";

describe("a field after its save", () => {
  test("the draft saved is cleared, and the field closes", () => {
    expect(afterSave("new-key-0123", "new-key-0123")).toEqual({ draft: null, editing: false });
    expect(afterSave(null, "new-key-0123")).toEqual({ draft: null, editing: false });
  });

  test("a newer draft typed meanwhile is kept, and the field stays open for it", () => {
    expect(afterSave("newer-key-4567", "new-key-0123")).toEqual({ draft: "newer-key-4567", editing: true });
    // Cleared meanwhile: an empty draft is still a draft
    expect(afterSave("", "new-key-0123")).toEqual({ draft: "", editing: true });
  });
});

describe("what a field saves with the settings it belongs with", () => {
  const one = { OIDC_ISSUER: "https://one.example.com" };
  const two = { OIDC_ISSUER: "https://two.example.com" };

  test("with them as they were when its typing began", () => {
    expect(pairedSave("OIDC_CLIENT_SECRET", "s3cret", one, one)).toEqual({ ...one, OIDC_CLIENT_SECRET: "s3cret" });
    // Nothing captured yet: as the page shows them
    expect(pairedSave("OIDC_CLIENT_SECRET", "s3cret", one, undefined)).toEqual({ ...one, OIDC_CLIENT_SECRET: "s3cret" });
    expect(pairedSave("SUGOI_URL", "http://x", undefined, undefined)).toEqual({ SUGOI_URL: "http://x" });
  });

  test("nothing, when they changed since its typing began", () => {
    expect(pairedSave("OIDC_CLIENT_SECRET", "s3cret", two, one)).toBeNull();
    // …or one is no longer there at all
    expect(pairedSave("OIDC_CLIENT_SECRET", "s3cret", {}, one)).toBeNull();
  });

  test("clearing goes alone, so it can't put back what the page showed of them", () => {
    expect(pairedSave("OIDC_CLIENT_SECRET", "", one, one)).toEqual({ OIDC_CLIENT_SECRET: "" });
    expect(pairedSave("OIDC_CLIENT_SECRET", "", two, one)).toEqual({ OIDC_CLIENT_SECRET: "" });
  });
});
