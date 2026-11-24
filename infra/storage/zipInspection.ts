import * as FileSystem from 'expo-file-system/legacy';
import { Inflate } from 'fflate';

import { validateFilePath } from '../../lib/validators';

const EOCD_SIGNATURE = 0x06054b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const DESCRIPTOR_SIGNATURE = 0x08074b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const MAX_EOCD_SEARCH = 65_557; // 64KiB comment + EOCD structure
const ZIP64_U16_MAX = 0xffff;
const ZIP64_U32_MAX = 0xffffffff;

export type ZipInspectionLimits = {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalUncompressedBytes: number;
};

export type ZipArchiveEntry = {
  path: string;
  compressedBytes: number;
  uncompressedBytes: number;
  isDirectory: boolean;
};

export type ZipInspectionIssue = {
  path: string;
  reason: string;
};

export type ZipInspectionResult = {
  valid: boolean;
  entries: ZipArchiveEntry[];
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
  issues: ZipInspectionIssue[];
  errors: string[];
};

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  ) >>> 0;
}

function decodeBase64(base64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(base64, 'base64'));
  }

  if (typeof atob === 'function') {
    const binary = atob(base64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  throw new Error('ZIP-Metadaten können auf diesem Gerät nicht gelesen werden.');
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const start = Math.max(0, bytes.length - MAX_EOCD_SEARCH);
  for (let offset = bytes.length - 22; offset >= start; offset -= 1) {
    if (readUint32LE(bytes, offset) === EOCD_SIGNATURE && offset + 22 + readUint16LE(bytes, offset + 20) === bytes.length) {
      return offset;
    }
  }
  return -1;
}

function validateEntryPath(
  rawPath: string,
  isDirectory: boolean,
): { valid: boolean; normalized?: string; reason?: string } {
  const candidate = isDirectory ? rawPath.replace(/\/+$/, '') : rawPath;
  if (!candidate.trim()) {
    return { valid: false, reason: 'Pfad ist leer' };
  }
  if (candidate.includes('\\')) {
    return { valid: false, reason: 'Pfad darf keine Backslashes enthalten' };
  }
  if (/[%?#]/.test(candidate) || [...candidate].some((char) => char.charCodeAt(0) < 32)) {
    return { valid: false, reason: 'Pfad enthält unzulässige Zeichen' };
  }

  const validation = validateFilePath(candidate, { directory: isDirectory });
  if (!validation.valid) {
    return { valid: false, reason: validation.errors.join('; ') };
  }

  return { valid: true, normalized: validation.normalized };
}

export function inspectZipArchiveBytes(
  bytes: Uint8Array,
  limits: ZipInspectionLimits,
  verifyPayload = false,
): ZipInspectionResult {
  const errors: string[] = [];
  const issues: ZipInspectionIssue[] = [];
  const entries: ZipArchiveEntry[] = [];

  if (!(bytes instanceof Uint8Array) || bytes.length < 22) {
    return {
      valid: false,
      entries: [],
      totalCompressedBytes: 0,
      totalUncompressedBytes: 0,
      issues: [{ path: '(archive)', reason: 'ZIP-Datei ist leer oder unvollständig' }],
      errors: ['ZIP-Datei ist leer oder unvollständig'],
    };
  }

  const eocdOffset = findEndOfCentralDirectory(bytes);
  if (eocdOffset < 0) {
    return {
      valid: false,
      entries: [],
      totalCompressedBytes: 0,
      totalUncompressedBytes: 0,
      issues: [{ path: '(archive)', reason: 'ZIP-Zentralverzeichnis wurde nicht gefunden' }],
      errors: ['ZIP-Zentralverzeichnis wurde nicht gefunden'],
    };
  }

  const entryCount = readUint16LE(bytes, eocdOffset + 10);
  const centralDirectorySize = readUint32LE(bytes, eocdOffset + 12);
  const centralDirectoryOffset = readUint32LE(bytes, eocdOffset + 16);

  if (
    entryCount === ZIP64_U16_MAX ||
    centralDirectorySize === ZIP64_U32_MAX ||
    centralDirectoryOffset === ZIP64_U32_MAX
  ) {
    return {
      valid: false,
      entries: [],
      totalCompressedBytes: 0,
      totalUncompressedBytes: 0,
      issues: [{ path: '(archive)', reason: 'ZIP64 wird für den Import nicht unterstützt' }],
      errors: ['ZIP64 wird für den Import nicht unterstützt'],
    };
  }

  if (entryCount === 0) {
    return {
      valid: false,
      entries: [],
      totalCompressedBytes: 0,
      totalUncompressedBytes: 0,
      issues: [{ path: '(archive)', reason: 'ZIP enthält keine Dateien' }],
      errors: ['ZIP enthält keine Dateien'],
    };
  }

  if (
    entryCount > limits.maxEntries ||
    readUint16LE(bytes, eocdOffset + 4) !== 0 ||
    readUint16LE(bytes, eocdOffset + 6) !== 0 ||
    readUint16LE(bytes, eocdOffset + 8) !== entryCount
  ) {
    const reason = "ZIP hat zu viele Einträge oder liegt auf mehreren Datenträgern.";
    return { valid: false, entries, issues: [{ path: "(archive)", reason }], errors: [reason], totalCompressedBytes: 0, totalUncompressedBytes: 0 };
  }

  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (centralDirectoryEnd !== eocdOffset) {
    return {
      valid: false,
      entries: [],
      totalCompressedBytes: 0,
      totalUncompressedBytes: 0,
      issues: [{ path: '(archive)', reason: 'ZIP-Zentralverzeichnis ist beschädigt oder unvollständig' }],
      errors: ['ZIP-Zentralverzeichnis ist beschädigt oder unvollständig'],
    };
  }

  let cursor = centralDirectoryOffset;
  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;
  const seenPaths = new Map<string, boolean>();
  const dataRanges: { start: number; end: number; compressed: number; uncompressed: number; method: number; dataOffset: number; path: string }[] = [];

  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > centralDirectoryEnd) {
      errors.push('ZIP-Zentralverzeichnis ist beschädigt oder unvollständig');
      break;
    }

    const signature = readUint32LE(bytes, cursor);
    if (signature !== CENTRAL_DIRECTORY_SIGNATURE) {
      errors.push('ZIP-Zentralverzeichnis enthält einen ungültigen Eintrag');
      break;
    }

    const compressedBytes = readUint32LE(bytes, cursor + 20);
    const uncompressedBytes = readUint32LE(bytes, cursor + 24);
    const fileNameLength = readUint16LE(bytes, cursor + 28);
    const extraLength = readUint16LE(bytes, cursor + 30);
    const commentLength = readUint16LE(bytes, cursor + 32);
    const headerSize = 46 + fileNameLength + extraLength + commentLength;

    if (cursor + headerSize > centralDirectoryEnd) {
      errors.push('ZIP-Eintrag ist beschädigt oder unvollständig');
      break;
    }

    if (compressedBytes === ZIP64_U32_MAX || uncompressedBytes === ZIP64_U32_MAX) {
      issues.push({ path: '(archive)', reason: 'ZIP64-Einträge werden für den Import nicht unterstützt' });
      errors.push('ZIP64-Einträge werden für den Import nicht unterstützt');
      break;
    }

    const fileNameBytes = bytes.slice(cursor + 46, cursor + 46 + fileNameLength);
    const rawPath = decodeUtf8(fileNameBytes);
    const isDirectory = rawPath.endsWith('/');

    const pathValidation = validateEntryPath(rawPath, isDirectory);
    const flags = readUint16LE(bytes, cursor + 8);
    const method = readUint16LE(bytes, cursor + 10);
    const crc = readUint32LE(bytes, cursor + 16);
    const mode = readUint32LE(bytes, cursor + 38) >>> 16;
    const fileType = mode & 0xf000;
    const localOffset = readUint32LE(bytes, cursor + 42);
    let issue = pathValidation.reason;
    if (
      (fileType !== 0 && fileType !== (isDirectory ? 0x4000 : 0x8000)) ||
      (flags & ~0x080e) !== 0 || (method !== 0 && method !== 8) ||
      (isDirectory && uncompressedBytes !== 0) ||
      (method === 0 && compressedBytes !== uncompressedBytes) ||
      readUint16LE(bytes, cursor + 34) !== 0
    ) issue ??= "ZIP-Eintragtyp, Verschlüsselung oder Kompressionsmethode wird nicht unterstützt.";

    let dataOffset = 0;
    let end = 0;
    if (localOffset + 30 <= centralDirectoryOffset && readUint32LE(bytes, localOffset) === LOCAL_FILE_SIGNATURE) {
      const localNameLength = readUint16LE(bytes, localOffset + 26);
      const localExtraLength = readUint16LE(bytes, localOffset + 28);
      const localNameStart = localOffset + 30;
      dataOffset = localNameStart + localNameLength + localExtraLength;
      end = dataOffset + compressedBytes;
      const usesDescriptor = (flags & 8) !== 0;
      const matchesLocal = (actual: number, expected: number) => actual === expected || (usesDescriptor && actual === 0);
      if (
        end > centralDirectoryOffset || localNameLength !== fileNameLength ||
        readUint16LE(bytes, localOffset + 6) !== flags ||
        readUint16LE(bytes, localOffset + 8) !== method ||
        !matchesLocal(readUint32LE(bytes, localOffset + 14), crc) ||
        !matchesLocal(readUint32LE(bytes, localOffset + 18), compressedBytes) ||
        !matchesLocal(readUint32LE(bytes, localOffset + 22), uncompressedBytes) ||
        !fileNameBytes.every((byte, index) => byte === bytes[localNameStart + index])
      ) {
        issue ??= "Lokaler ZIP-Header weicht vom Zentralverzeichnis ab.";
      }
      if (usesDescriptor && !issue) {
        if (end + 4 <= centralDirectoryOffset && readUint32LE(bytes, end) === DESCRIPTOR_SIGNATURE) end += 4;
        if (end + 12 > centralDirectoryOffset || readUint32LE(bytes, end) !== crc ||
            readUint32LE(bytes, end + 4) !== compressedBytes || readUint32LE(bytes, end + 8) !== uncompressedBytes) {
          issue = "ZIP-Datendeskriptor ist ungültig.";
        }
        end += 12;
      }
    } else {
      issue ??= "Lokaler ZIP-Header fehlt.";
    }

    const path = pathValidation.normalized ?? rawPath;
    if (pathValidation.valid && seenPaths.has(path)) issue ??= "Duplizierter Dateipfad im Archiv";
    if (uncompressedBytes > limits.maxFileBytes) issue ??= "Datei zu groß im Archiv";
    if (issue) issues.push({ path: rawPath || "(leer)", reason: issue });
    if (!issue) {
      seenPaths.set(path, isDirectory);
      dataRanges.push({ start: localOffset, end, dataOffset, method, compressed: compressedBytes, uncompressed: uncompressedBytes, path });
      if (!isDirectory) entries.push({ path, compressedBytes, uncompressedBytes, isDirectory: false });
    }
    totalCompressedBytes += compressedBytes;
    totalUncompressedBytes += uncompressedBytes;

    cursor += headerSize;
  }

  if (cursor !== centralDirectoryEnd) errors.push("ZIP-Zentralverzeichnis hat eine ungültige Länge.");

  let previousEnd = 0;
  for (const range of dataRanges.sort((first, second) => first.start - second.start)) {
    if (range.start < previousEnd) issues.push({ path: range.path, reason: "Überlappende ZIP-Einträge" });
    previousEnd = range.end;
    const parts = range.path.split("/");
    for (let index = 1; index < parts.length; index++) {
      if (seenPaths.get(parts.slice(0, index).join("/")) === false) {
        issues.push({ path: range.path, reason: "Datei wird zugleich als Verzeichnis verwendet." });
        break;
      }
    }
  }

  if (verifyPayload && issues.length === 0 && errors.length === 0 && totalUncompressedBytes <= limits.maxTotalUncompressedBytes) {
    for (const range of dataRanges) {
      if (range.method !== 8) continue;
      let inflated = 0;
      try {
        const inflate = new Inflate((chunk) => {
          inflated += chunk.length;
          if (inflated > range.uncompressed) throw new Error("ZIP-Eintrag entpackt mehr Daten als angegeben.");
        });
        const compressedEnd = range.dataOffset + range.compressed;
        for (let offset = range.dataOffset; offset < compressedEnd; offset += 4096) {
          const pushEnd = Math.min(offset + 4096, compressedEnd);
          inflate.push(bytes.subarray(offset, pushEnd), pushEnd === compressedEnd);
        }
        if (inflated !== range.uncompressed || range.compressed === 0) throw new Error("ZIP-Eintrag ist unvollständig.");
      } catch {
        issues.push({ path: range.path, reason: "Komprimierte ZIP-Daten passen nicht zum Zentralverzeichnis." });
        break;
      }
    }
  }

  if (issues.length > 0) {
    errors.push('ZIP-Metadatenprüfung fehlgeschlagen');
  }

  if (totalUncompressedBytes > limits.maxTotalUncompressedBytes) {
    errors.push(
      `ZIP entpackt zu viele Daten (${(totalUncompressedBytes / (1024 * 1024)).toFixed(2)}MB > ${(limits.maxTotalUncompressedBytes / (1024 * 1024)).toFixed(2)}MB)`,
    );
  }

  return {
    valid: errors.length === 0,
    entries,
    totalCompressedBytes,
    totalUncompressedBytes,
    issues,
    errors,
  };
}

export async function inspectZipArchiveFromUri(
  uri: string,
  limits: ZipInspectionLimits,
): Promise<ZipInspectionResult> {
  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
  });

  return inspectZipArchiveBytes(decodeBase64(base64), limits, true);
}
