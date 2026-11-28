const TOKEN_PREFIX = "ptk_v2_";
const DIGEST_PREFIX = "psh_v2_";
const TOKEN_PATTERN = /^ptk_v2_[A-Za-z0-9_-]{43}$/;
const LEGACY_TOKEN_PATTERN = /^psh_v1_[A-Za-z0-9_-]{43}$/;

function encodeBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function hashPreviewToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return DIGEST_PREFIX + encodeBase64Url(new Uint8Array(digest));
}

export async function createPreviewAccess(): Promise<{ token: string; digest: string }> {
  const token = TOKEN_PREFIX + encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  return { token, digest: await hashPreviewToken(token) };
}

export async function resolvePreviewSecretLookup(token: string): Promise<string | null> {
  if (TOKEN_PATTERN.test(token)) return hashPreviewToken(token);
  // Old links contain the stored v1 value. Expiry still applies and v2 digests are never accepted here.
  if (LEGACY_TOKEN_PATTERN.test(token)) return token;
  return null;
}
