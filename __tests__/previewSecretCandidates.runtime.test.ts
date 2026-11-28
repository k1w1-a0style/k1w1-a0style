import { createHash } from "node:crypto";
import { createPreviewAccess, resolvePreviewSecretLookup } from "../supabase/functions/_shared/previewAccess";

describe("preview access token runtime contract", () => {
  it("generates independently random tokens and stores a SHA-256 digest", async () => {
    const first = await createPreviewAccess();
    const second = await createPreviewAccess();
    const expectedDigest = createHash("sha256").update(first.token).digest("base64url");

    expect(first.token).toMatch(/^ptk_v2_[A-Za-z0-9_-]{43}$/);
    expect(first.token).not.toBe(second.token);
    expect(first.digest).toBe(`psh_v2_${expectedDigest}`);
    await expect(resolvePreviewSecretLookup(first.token)).resolves.toBe(first.digest);
    await expect(resolvePreviewSecretLookup(first.digest)).resolves.toBeNull();
  });

  it("matches issued v1 link tokens using the legacy namespace during the TTL window", async () => {
    const legacyLinkToken = "psh_v1_" + "a".repeat(43);
    await expect(resolvePreviewSecretLookup(legacyLinkToken)).resolves.toBe(legacyLinkToken);
  });

  it.each(["", "short", "invalid token with spaces", "ptk_v2_partial", "psh_v1_partial"])(
    "rejects malformed preview tokens",
    async (token) => {
      await expect(resolvePreviewSecretLookup(token)).resolves.toBeNull();
    },
  );
});
