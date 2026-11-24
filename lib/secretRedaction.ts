/**
 * Terminal / debug log redaction helpers.
 *
 * Goal: keep logs useful while preventing accidental leakage of credentials.
 *
 * NOTE: This is best-effort pattern matching. We intentionally prefer false-positives
 * (redact too much) over false-negatives (leak secrets).
 */

const REDACTED = '<redacted>';
const REDACTED_JWT = '<redacted-jwt>';
const REDACTED_DEPTH_LIMIT = '<redacted-depth-limit>';
const MAX_REDACTION_DEPTH = 6;

const SENSITIVE_KEY_PARTS = [
  'token',
  'secret',
  'apikey',
  'api_key',
  'authorization',
  'password',
  'passwd',
  'session',
  'cookie',
  'clientsecret',
  'client_secret',
  'servicerole',
  'service_role',
  'privatekey',
  'private_key',
  'bearer',
];

function replaceAllSafe(
  input: string,
  re: RegExp,
  replacement: string | ((substring: string, ...args: string[]) => string),
): string {
  try {
    return typeof replacement === "string"
      ? input.replace(re, replacement)
      : input.replace(re, replacement);
  } catch {
    return input;
  }
}

export function redactSecrets(input: string): string {
  let out = input;

  // Authorization header (covers "Authorization: Bearer ..." and other schemes).
  // We keep the "Bearer" scheme visible, because it is useful for debugging.
  // NOTE: avoid regex backtracking edge-cases that can accidentally drop "Bearer".
  out = replaceAllSafe(out, /(authorization\s*[:=]\s*)([^\n\r]+)/gi, (_m, p1: string, p2: string) => {
    const raw = String(p2);
    const trimmed = raw.trimStart();
    if (/^bearer\s+/i.test(trimmed)) {
      return `${p1}Bearer ${REDACTED}`;
    }
    return `${p1}${REDACTED}`;
  });

  // JWT-like token (3 dot-separated base64-ish parts).
  out = replaceAllSafe(
    out,
    /\beyJ[a-zA-Z0-9_-]{5,}\.[a-zA-Z0-9_-]{5,}\.[a-zA-Z0-9_-]{5,}\b/g,
    REDACTED_JWT
  );

  // Supabase anon/service role keys (best-effort).
  out = replaceAllSafe(
    out,
    /\b(anon|service)_key\s*[:=]\s*([A-Za-z0-9._-]{20,})\b/gi,
    `$1_key=${REDACTED}`
  );

  // Common API key formats (OpenAI/others): sk_*...
  out = replaceAllSafe(out, /\b(sk_(?:test_|live_)?[A-Za-z0-9]{10,})\b/g, REDACTED);
  out = replaceAllSafe(out, /\b(sk-(?:proj|live|test)-[A-Za-z0-9_-]{10,})\b/g, REDACTED);

  // Provider-specific API key formats.
  out = replaceAllSafe(out, /\b(gsk_[A-Za-z0-9_-]{10,})\b/g, REDACTED);
  out = replaceAllSafe(out, /\b(sk-ant-[A-Za-z0-9_-]{10,})\b/g, REDACTED);
  out = replaceAllSafe(out, /\b(AIza[0-9A-Za-z_-]{20,})\b/g, REDACTED);
  out = replaceAllSafe(out, /\b(hf_[A-Za-z0-9]{10,})\b/g, REDACTED);

  // apiKey="..." / api_key: ...
  out = replaceAllSafe(
    out,
    /\b(api[_-]?key)\s*[:=]\s*"?([^\s"\n\r]{8,})"?/gi,
    `$1="${REDACTED}"`
  );

  // x-api-key headers.
  out = replaceAllSafe(
    out,
    /(x-api-key\s*[:=]\s*)([^\s\n\r]+)/gi,
    `$1${REDACTED}`
  );

  // Project admin headers.
  out = replaceAllSafe(
    out,
    /(x-k1w1-admin-key\s*[:=]\s*)([^\s\n\r]+)/gi,
    `$1${REDACTED}`
  );

  // Cookie / Set-Cookie headers.
  out = replaceAllSafe(
    out,
    /((?:set-cookie|cookie)\s*[:=]\s*)([^\n\r]+)/gi,
    `$1${REDACTED}`
  );

  // Common credential assignments beyond apiKey/token.
  out = replaceAllSafe(
    out,
    /\b(password|passwd|client[_-]?secret)\s*[:=]\s*"?([^\s"\n\r]{4,})"?/gi,
    `$1="${REDACTED}"`
  );

  // Project-specific admin/signing/master/workflow/keystore assignments.
  out = replaceAllSafe(
    out,
    /\b((?!x-k1w1-admin-key\b)(?=[a-z0-9_-]*(?:admin|signing|master|workflow|keystore))[a-z0-9_-]*(?:key|token|secret))\s*[:=]\s*"?([^\s"\n\r]{8,})"?/gi,
    `$1="${REDACTED}"`
  );

  // Common Supabase/Expo env-style assignments.
  out = replaceAllSafe(
    out,
    /\b((?:supabase|expo)(?:[_-]?(?:url|anon|token|key|secret|service[_-]?role|access[_-]?token|refresh[_-]?token))+)\s*[:=]\s*"?([^\s"\n\r]{8,})"?/gi,
    `$1="${REDACTED}"`
  );

  // npm auth tokens in .npmrc style files.
  out = replaceAllSafe(
    out,
    /(_authToken\s*[=:]\s*)([^\s\n\r]+)/gi,
    `$1${REDACTED}`
  );

  // Bearer tokens inside text.
  out = replaceAllSafe(out, /\bBearer\s+([A-Za-z0-9._-]{10,})\b/g, `Bearer ${REDACTED}`);

  // GitHub PATs and fine-grained token formats.
  out = replaceAllSafe(
    out,
    /\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    REDACTED
  );

  // token= / access_token= / refresh_token=
  out = replaceAllSafe(
    out,
    /\b(access[_-]?token|refresh[_-]?token|token)\s*[:=]\s*"?([^\s"\n\r]{8,})"?/gi,
    `$1="${REDACTED}"`
  );

  return out;
}

export function containsArchiveCredential(path: string, content: string): boolean {
  const basename = path.split("/").pop() ?? "";
  const isEnvironmentSample = /[.](?:example|sample|template)$/i.test(basename);
  return (
    /^(?:[.]npmrc|[.]netrc|[.]pypirc|[.]git-credentials|credentials[.]json|id_(?:rsa|dsa|ecdsa|ed25519))$/i.test(basename) ||
    (!isEnvironmentSample && /^[.]env(?:[.]|$)/i.test(basename)) ||
    /[.](?:key|pem|p12|pfx|jks|keystore|mobileprovision)$/i.test(basename) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(content) ||
    /\b(?:eyJ[A-Za-z0-9_-]{5,}[.][A-Za-z0-9_-]{5,}[.][A-Za-z0-9_-]{5,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:sk-(?:proj-|live-|test-|ant-)?|gsk_|npm_|sb_secret_)[A-Za-z0-9_-]{20,})\b/.test(content) ||
    /\b(?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|password|_authToken)["']?\s*[:=]\s*["'][^\s"'$`{}<>]{8,}["']/i.test(content)
  );
}

function isSensitiveObjectKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return false;
  return SENSITIVE_KEY_PARTS.some((part) => normalized.includes(part.replace(/[^a-z0-9]/g, '')));
}

function redactUnknownInternal(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (depth >= MAX_REDACTION_DEPTH) return REDACTED_DEPTH_LIMIT;

  if (value instanceof Date || value instanceof RegExp) return value;

  if (value instanceof Error) {
    const redactedError = new Error(redactSecrets(value.message));
    redactedError.name = value.name;
    if (typeof value.stack === "string") {
      redactedError.stack = redactSecrets(value.stack);
    }
    const redactedRecord = redactedError as Error & Record<string, unknown>;
    const original = value as unknown as Record<string, unknown>;
    for (const [key, nestedValue] of Object.entries(original)) {
      redactedRecord[key] = isSensitiveObjectKey(key)
        ? REDACTED
        : redactUnknownInternal(nestedValue, seen, depth + 1);
    }
    return redactedError;
  }

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((entry) => redactUnknownInternal(entry, seen, depth + 1));
  }

  const original = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, nestedValue] of Object.entries(original)) {
    out[key] = isSensitiveObjectKey(key)
      ? REDACTED
      : redactUnknownInternal(nestedValue, seen, depth + 1);
  }
  return out;
}

export function redactUnknownForLogging(value: unknown): unknown {
  return redactUnknownInternal(value, new WeakSet<object>(), 0);
}

/**
 * Truncate to a hard maximum while appending a marker.
 * If the marker itself is longer than maxChars, we return a clipped marker.
 */
export function truncateWithMarker(input: string, maxChars: number, marker = '…<truncated>'): string {
  if (maxChars <= 0) return '';
  if (input.length <= maxChars) return input;

  if (marker.length >= maxChars) {
    return marker.slice(0, maxChars);
  }

  const keep = maxChars - marker.length;
  return input.slice(0, keep) + marker;
}
