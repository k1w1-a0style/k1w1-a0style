import {
  TABLE,
  PREVIEW_UUID_RE,
  classifyPreviewRecordLookupFailure,
  classifyPreviewRecordShape,
  getSupabaseBaseUrl,
  supabaseHeaders,
} from "./helpers.ts";
import type { PreviewRecord, PreviewRecordLookupResult } from "./helpers.ts";
import { fetchWithTimeout } from "../_shared/fetchWithTimeout.ts";

export async function fetchPreviewRecord(lookupSecret: string): Promise<PreviewRecordLookupResult> {
  const base = getSupabaseBaseUrl();
  if (!base) return { ok: false, code: classifyPreviewRecordLookupFailure({ missingBaseUrl: true }) };

  let headers: Record<string, string>;
  try {
    headers = supabaseHeaders();
  } catch {
    return { ok: false, code: classifyPreviewRecordLookupFailure({ missingServiceRoleKey: true }) };
  }

  const select = "id,name,created_at,expires_at,project_id,files,dependencies,meta";
  const restUrl =
    `${base.replace(/\/+$/, "")}/rest/v1/${TABLE}?secret=eq.${encodeURIComponent(lookupSecret)}` +
    `&select=${encodeURIComponent(select)}&limit=1`;

  try {
    const response = await fetchWithTimeout(restUrl, {
      timeoutMs: 8000,
      timeoutMessage: "preview_page lookup timed out",
      method: "GET",
      headers,
    });

    if (!response.ok || !response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
      return { ok: false, code: "preview_db_error" };
    }

    const records: unknown = await response.json();
    if (!Array.isArray(records)) return { ok: false, code: "preview_db_error" };
    if (records.length === 0) return { ok: true, record: null };
    if (records.length !== 1) return { ok: false, code: "preview_db_error" };

    const record = records[0] as PreviewRecord | null;
    const shapeError = classifyPreviewRecordShape(record);
    if (shapeError) return { ok: false, code: shapeError };
    return { ok: true, record };
  } catch {
    return { ok: false, code: "preview_db_error" };
  }
}

export async function deleteExpiredPreviewRecord(record: Pick<PreviewRecord, "id" | "expires_at">): Promise<void> {
  const base = getSupabaseBaseUrl();
  if (!base || !PREVIEW_UUID_RE.test(record.id) || !isExpired(record.expires_at)) {
    throw new Error("Invalid expired preview cleanup request");
  }

  const query = new URLSearchParams({
    id: `eq.${record.id}`,
    expires_at: `eq.${record.expires_at}`,
  });
  const response = await fetchWithTimeout(`${base.replace(/\/+$/, "")}/rest/v1/${TABLE}?${query}`, {
    timeoutMs: 6000,
    timeoutMessage: "preview_page cleanup timed out",
    method: "DELETE",
    headers: supabaseHeaders(),
  });
  if (!response.ok) throw new Error(`Preview cleanup HTTP ${response.status}`);
}

export function isExpired(expiresAtIso: string | null | undefined): boolean {
  if (!expiresAtIso) return false;
  const t = Date.parse(expiresAtIso);
  return Number.isFinite(t) && t <= Date.now();
}
