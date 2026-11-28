// supabase/functions/preview_page/index.ts
// Thin route/orchestration facade for preview page delivery.

import {
  MAX_FILES_BYTES,
  approxFilesPayloadSize,
  classifyPreviewPageUnexpectedError,
  getRequestRateLimitSubject,
  html,
  htmlPreviewError,
  isPreviewTtlValid,
  previewPageErrorResponse,
  randomNonce,
  rateLimit,
  resolvePreviewRuntimePolicy,
  requireDurableRateLimit,
} from "./helpers.ts";
import type { PreviewMeta } from "./contracts.ts";
import { deleteExpiredPreviewRecord, fetchPreviewRecord, isExpired } from "./store.ts";
import { resolvePreviewSecretLookup } from "../_shared/previewAccess.ts";
import { formatPreviewTimestamp, parsePreviewPageRequest, withToggleUrl } from "./request.ts";
import { renderFragmentBootstrapPage, renderPage, renderPreviewResponse } from "./render.ts";

Deno.serve(async (req) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return previewPageErrorResponse({
      code: "preview_payload_invalid",
      nonce: randomNonce(),
      title: "Method not allowed",
      message: "Preview page accepts GET/HEAD only.",
      status: 405,
    });
  }

  const durableRl = await requireDurableRateLimit(req, {
    scope: "preview_page",
    subject: getRequestRateLimitSubject(req),
    max: 60,
    windowMs: 60_000,
    enforceDurable: true,
  });
  if (durableRl) return durableRl;

  const rl = rateLimit(req, "preview_page", 60, 60_000);
  if (rl) return rl;

  const started = Date.now();

  try {
    const { url, secret, showRawLogs, showRuntimeErrors, transport } = parsePreviewPageRequest(req);
    const nonce = randomNonce();

    if (!secret) {
      if (transport === "fragment") {
        return html(renderFragmentBootstrapPage({ nonce }), nonce, 200);
      }
      return html(
        `<!doctype html><meta charset="utf-8"><title>Missing secret</title><pre>Missing preview secret header.</pre>`,
        nonce,
        400,
      );
    }

    const lookupSecret = await resolvePreviewSecretLookup(secret);
    if (!lookupSecret) {
      return htmlPreviewError({
        code: "preview_payload_invalid",
        nonce,
        title: "Invalid preview token",
        message: "Preview token has an invalid format.",
      });
    }

    const recordResult = await fetchPreviewRecord(lookupSecret);
    if (recordResult.ok === false) {
      return previewPageErrorResponse({
        code: recordResult.code,
        nonce,
      });
    }

    const record = recordResult.record;
    if (!record) {
      return htmlPreviewError({
        code: "preview_not_found",
        nonce,
        title: "Not found",
        message: "Preview not found (invalid secret?)",
      });
    }

    if (isExpired(record.expires_at)) {
      try {
        await deleteExpiredPreviewRecord(record);
      } catch {
        console.warn("[preview_page] expired record cleanup failed");
      }
      return htmlPreviewError({
        code: "preview_expired",
        nonce,
        title: "Expired",
        message: "Preview expired. Please create a new one.",
      });
    }
    if (!isPreviewTtlValid(record.created_at, record.expires_at)) {
      return htmlPreviewError({
        code: "preview_payload_invalid",
        nonce,
        title: "Invalid preview TTL",
        message: "Preview token TTL is invalid.",
      });
    }

    const fileBytes = approxFilesPayloadSize(record.files ?? {});
    if (fileBytes > MAX_FILES_BYTES) {
      return htmlPreviewError({
        code: "preview_payload_too_large",
        nonce,
        title: "Too large",
        message: "Preview files exceed size limit.",
      });
    }

    const metaTemplate =
      record?.meta && typeof record.meta === "object"
        ? (record.meta as PreviewMeta).template
        : undefined;

    const logsToggleUrl = withToggleUrl({
      baseUrl: url,
      showRawLogs: !showRawLogs,
      showRuntimeErrors,
      accessToken: secret,
    });
    const runtimeErrorsToggleUrl = withToggleUrl({
      baseUrl: url,
      showRawLogs,
      showRuntimeErrors: !showRuntimeErrors,
      accessToken: secret,
    });

    const page = renderPage({
      nonce,
      name: record.name || "Preview",
      createdAt: formatPreviewTimestamp(record.created_at),
      expiresAt: formatPreviewTimestamp(record.expires_at),
      files: record.files ?? {},
      dependencies: record.dependencies ?? undefined,
      template: typeof metaTemplate === "string" ? metaTemplate : undefined,
      showRawLogs,
      showRuntimeErrors,
      logsToggleUrl,
      runtimeErrorsToggleUrl,
      allowEsmShCdn: resolvePreviewRuntimePolicy().allowEsmShCdn,
    });

    const ms = Date.now() - started;
    const fileCount = Object.keys(record.files).length;
    console.warn(
      `[preview_page] files=${fileCount} bytes=${fileBytes} logs=${showRawLogs ? "on" : "off"} runtimeErrors=${showRuntimeErrors ? "on" : "off"} ms=${ms}`,
    );

    return renderPreviewResponse({ page, nonce });
  } catch (e) {
    const code = classifyPreviewPageUnexpectedError(e);
    console.error("[preview_page] error:", code);
    return previewPageErrorResponse({ code, nonce: randomNonce() });
  }
});
