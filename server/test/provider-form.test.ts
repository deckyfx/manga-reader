/**
 * The sign-in provider's form (client/lib/provider-form.ts): one Save sends one request with only what changed, a new
 * secret always goes with its issuer, and changing the issuer without a new secret is said to forget the old one.
 */
import { describe, expect, test } from "bun:test";
import { draftFrom, forgetsSecret, formFrom, providerChanges, type ProviderSaved } from "../client/lib/provider-form";

const saved: ProviderSaved = { enabled: false, only: false, issuer: "https://one.example.com", clientId: "manga", buttonText: "", secretSet: true };

describe("what one Save sends", () => {
  test("nothing, for a form nobody changed", () => {
    expect(providerChanges(saved, draftFrom(saved))).toEqual({});
  });

  test("every field changed, in one request, and nothing that wasn't", () => {
    const draft = { ...draftFrom(saved), enabled: true, only: true, clientId: "reader", buttonText: "Sign in with Pocket ID" };
    expect(providerChanges(saved, draft)).toEqual({ OIDC_ENABLED: "true", OIDC_ONLY: "true", OIDC_CLIENT_ID: "reader", OIDC_BUTTON_TEXT: "Sign in with Pocket ID" });
  });

  test("what is typed is trimmed, so spaces alone change nothing", () => {
    expect(providerChanges(saved, { ...draftFrom(saved), issuer: " https://one.example.com ", clientId: "manga " })).toEqual({});
  });

  test("a new secret goes with its issuer, changed or not", () => {
    expect(providerChanges(saved, { ...draftFrom(saved), secret: "s3cret" })).toEqual({ OIDC_ISSUER: "https://one.example.com", OIDC_CLIENT_SECRET: "s3cret" });
    expect(providerChanges(saved, { ...draftFrom(saved), issuer: "https://two.example.com", secret: "s3cret" }))
      .toEqual({ OIDC_ISSUER: "https://two.example.com", OIDC_CLIENT_SECRET: "s3cret" });
  });

  test("removing the secret clears it, and only when there is one to remove", () => {
    expect(providerChanges(saved, { ...draftFrom(saved), removeSecret: true })).toEqual({ OIDC_CLIENT_SECRET: "" });
    expect(providerChanges({ ...saved, secretSet: false }, { ...draftFrom(saved), removeSecret: true })).toEqual({});
  });
});

describe("settings read again while somebody edits", () => {
  test("show through every field nobody touched, so a Save sends only what was edited", () => {
    // Button text edited here; meanwhile another admin moved to another provider, with its own secret
    const edits = { buttonText: "Sign in with Pocket ID" };
    const after: ProviderSaved = { ...saved, issuer: "https://two.example.com", clientId: "other" };
    const form = formFrom(after, edits);
    expect(form.issuer).toBe("https://two.example.com");
    expect(providerChanges(after, form)).toEqual({ OIDC_BUTTON_TEXT: "Sign in with Pocket ID" });
  });

  test("a secret typed then goes with the issuer the form shows now", () => {
    const after: ProviderSaved = { ...saved, issuer: "https://two.example.com" };
    expect(providerChanges(after, formFrom(after, { secret: "s3cret" }))).toEqual({ OIDC_ISSUER: "https://two.example.com", OIDC_CLIENT_SECRET: "s3cret" });
  });
});

describe("forgetting the saved secret", () => {
  test("is said when the issuer changes without a new secret", () => {
    expect(forgetsSecret(saved, { ...draftFrom(saved), issuer: "https://two.example.com" })).toBe(true);
  });

  test("isn't, with a new secret, asked to remove it, the same issuer, or no secret saved", () => {
    expect(forgetsSecret(saved, { ...draftFrom(saved), issuer: "https://two.example.com", secret: "s3cret" })).toBe(false);
    expect(forgetsSecret(saved, { ...draftFrom(saved), issuer: "https://two.example.com", removeSecret: true })).toBe(false);
    expect(forgetsSecret(saved, draftFrom(saved))).toBe(false);
    expect(forgetsSecret({ ...saved, secretSet: false }, { ...draftFrom(saved), issuer: "https://two.example.com" })).toBe(false);
  });
});
