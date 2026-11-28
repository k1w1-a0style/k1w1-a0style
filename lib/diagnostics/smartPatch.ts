// lib/diagnostics/smartPatch.ts

/**
 * Apply a "smart" JSON merge patch.
 * - Merges keys recursively (plain objects only)
 * - Prevents prototype pollution keys
 * - Preserves existing unrelated keys
 * - Caps merge depth/size to prevent pathological patches (DoS)
 */

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Caps to prevent pathological patches from exploding CPU/RAM.
// These numbers are generous for app configs, but stop abuse.
const MAX_MERGE_DEPTH = 40;
const MAX_MERGE_KEYS = 20_000;

const MAX_PATCH_TEXT_LENGTH = 1_000_000;

type MergeBudget = { entries: number; textLength: number };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function accountForText(length: number, budget: MergeBudget): void {
  budget.textLength += length;
  if (budget.textLength > MAX_PATCH_TEXT_LENGTH) {
    throw new Error("JSON merge patch enthält zu viel Text.");
  }
}

function clonePatch(value: unknown, depth: number, budget: MergeBudget): unknown {
  if (depth > MAX_MERGE_DEPTH) throw new Error(`JSON merge patch zu tief (>${MAX_MERGE_DEPTH})`);
  if (++budget.entries > MAX_MERGE_KEYS) throw new Error(`JSON merge patch zu groß (>${MAX_MERGE_KEYS} Einträge)`);

  if (Array.isArray(value)) {
    if (value.length > MAX_MERGE_KEYS - budget.entries) throw new Error("JSON merge patch enthält zu viele Array-Einträge.");
    return Array.from(value, (entry) => clonePatch(entry, depth + 1, budget));
  }
  if (isPlainObject(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      accountForText(key.length, budget);
      const normalized = clonePatch(entry, depth + 1, budget);
      if (!FORBIDDEN_KEYS.has(key)) result[key] = normalized;
    }
    return result;
  }

  if (typeof value === "string") accountForText(value.length, budget);
  if (value === null || typeof value === "string" || typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))) {
    return value;
  }
  throw new Error("JSON merge patch enthält einen ungültigen Wert.");
}

function mergePatch(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = isPlainObject(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete out[key];
    else out[key] = mergePatch(Object.prototype.hasOwnProperty.call(out, key) ? out[key] : undefined, value);
  }
  return out;
}

export function deepMergeSafe(base: unknown, patch: unknown): unknown {
  return mergePatch(base, clonePatch(patch, 0, { entries: 0, textLength: 0 }));
}

export type JsonMergeResult =
  | { ok: true; nextText: string; nextObj: unknown }
  | { ok: false; error: string };

function getErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Apply JSON merge patch on a JSON text.
 * - If createIfMissing is false and baseText is empty/missing → error.
 */
export function applyJsonMerge(
  baseText: string,
  patch: unknown,
  createIfMissing = false,
): JsonMergeResult {
  const trimmed = (baseText ?? "").trim();
  if (!trimmed) {
    if (!createIfMissing) return { ok: false, error: "Missing JSON content" };
  }

  let baseObj: unknown = {};
  if (trimmed) {
    try {
      baseObj = JSON.parse(trimmed);
    } catch (e: unknown) {
      return {
        ok: false,
        error: `Invalid JSON: ${getErrorMessage(e, "parse failed")}`,
      };
    }
  }

  try {
    const nextObj = deepMergeSafe(baseObj, patch);
    const nextText = JSON.stringify(nextObj, null, 2) + "\n";
    return { ok: true, nextText, nextObj };
  } catch (e: unknown) {
    return { ok: false, error: getErrorMessage(e, "Merge failed") };
  }
}

/**
 * Apply multiple jsonMerge patches to a set of files.
 * Used by Diagnostics to safely realize patch.jsonMerge.
 */
export async function applyJsonMergePatchSafe(
  files: Array<{ path: string; content: string }>,
  patches: Array<{ path: string; patch: unknown; createIfMissing?: boolean }>,
): Promise<Array<{ path: string; content: string }>> {
  const result = [...files];

  for (const jp of patches) {
    const idx = result.findIndex((f) => f.path === jp.path);

    if (idx === -1) {
      if (!jp.createIfMissing) continue;

      // create new file from empty object
      const merged = deepMergeSafe({}, jp.patch);
      result.push({
        path: jp.path,
        content: JSON.stringify(merged, null, 2) + "\n",
      });
      continue;
    }

    const file = result[idx];
    const applyResult = applyJsonMerge(
      file.content,
      jp.patch,
      Boolean(jp.createIfMissing),
    );
    if (!applyResult.ok) {
      throw new Error(applyResult.error || `JSON merge failed for ${jp.path}`);
    }

    result[idx] = { path: jp.path, content: applyResult.nextText };
  }

  return result;
}
