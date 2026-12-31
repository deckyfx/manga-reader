/**
 * The sign-in provider's settings as one form with one Save (Settings → Authentication): what is saved, what is typed,
 * and the one request that saves the difference. Pure, so it is tested without a browser.
 */

/** The provider's settings as the server holds them. A secret is never sent back: only whether one is set. */
export interface ProviderSaved {
  enabled: boolean;
  /** Signing in with the provider only: passwords refused while it works. */
  only: boolean;
  issuer: string;
  clientId: string;
  buttonText: string;
  secretSet: boolean;
}

/** What the form holds. `secret` is a new one typed ("" leaves the saved one); `removeSecret` asks to clear it. */
export interface ProviderDraft {
  enabled: boolean;
  only: boolean;
  issuer: string;
  clientId: string;
  buttonText: string;
  secret: string;
  removeSecret: boolean;
  /** The issuer the form showed when the secret's typing began: the provider the secret was typed for. */
  secretIssuer?: string;
}

/** A form showing what is saved, with nothing typed. */
export function draftFrom(saved: ProviderSaved): ProviderDraft {
  return { enabled: saved.enabled, only: saved.only, issuer: saved.issuer, clientId: saved.clientId, buttonText: saved.buttonText, secret: "", removeSecret: false };
}

/**
 * The form: what is saved now, with the fields somebody edited over it. Only the edited fields are kept, so settings
 * read again meanwhile (another admin's save) show through every field nobody touched here, and a Save never sends an
 * untouched field back as it was when the page loaded.
 */
export function formFrom(saved: ProviderSaved, edits: Partial<ProviderDraft>): ProviderDraft {
  return { ...draftFrom(saved), ...edits };
}

/**
 * The settings to save, as one request: only what differs from what is saved, so a save changes nothing it wasn't
 * asked to. A new secret always goes with the issuer it is for, which the server requires (it is saved in the same
 * transaction, so it can't be paired with an issuer another admin saved since the form was loaded). Empty when there
 * is nothing to save.
 */
/**
 * Whether the secret typed was typed for another issuer than the form shows now: another admin's save read in
 * meanwhile, or the issuer edited after it. Such a secret is never sent; it is typed again for the issuer shown.
 */
export function secretOutOfStep(draft: ProviderDraft): boolean {
  return draft.secret !== "" && draft.secretIssuer !== undefined && draft.secretIssuer.trim() !== draft.issuer.trim();
}

export function providerChanges(saved: ProviderSaved, draft: ProviderDraft): Record<string, string> {
  const changes: Record<string, string> = {};
  const issuer = draft.issuer.trim();
  if (draft.enabled !== saved.enabled) changes.OIDC_ENABLED = draft.enabled ? "true" : "false";
  if (draft.only !== saved.only) changes.OIDC_ONLY = draft.only ? "true" : "false";
  if (issuer !== saved.issuer) changes.OIDC_ISSUER = issuer;
  if (draft.clientId.trim() !== saved.clientId) changes.OIDC_CLIENT_ID = draft.clientId.trim();
  if (draft.buttonText.trim() !== saved.buttonText) changes.OIDC_BUTTON_TEXT = draft.buttonText.trim();
  if (draft.secret !== "" && !secretOutOfStep(draft)) {
    changes.OIDC_CLIENT_SECRET = draft.secret;
    changes.OIDC_ISSUER = issuer;
  } else if (draft.removeSecret && saved.secretSet) {
    changes.OIDC_CLIENT_SECRET = "";
  }
  return changes;
}

/**
 * Whether saving this form loses the saved secret without being asked to: another issuer saved without a new secret
 * makes the server forget the old one, which belonged to the old provider.
 */
export function forgetsSecret(saved: ProviderSaved, draft: ProviderDraft): boolean {
  return saved.secretSet && draft.secret === "" && !draft.removeSecret && draft.issuer.trim() !== saved.issuer;
}
