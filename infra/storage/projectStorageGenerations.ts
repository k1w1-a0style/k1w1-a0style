import AsyncStorage from "@react-native-async-storage/async-storage";
import { v4 as uuidv4 } from "uuid";
import { logger } from "../../lib/logger";
import {
  getUtf8ByteSize,
  PROJECT_STORAGE_KEY,
  PROJECT_STORAGE_CHUNK_KEY_PREFIX,
  PROJECT_STORAGE_CHUNK_MAX_BYTES,
  PROJECT_STORAGE_HARD_LIMIT_BYTES,
} from "./persistenceHelpers";

const MANIFEST_TYPE = "k1w1-project-storage-chunk-manifest";
const MAX_CHUNK_COUNT = Math.ceil(PROJECT_STORAGE_HARD_LIMIT_BYTES / (PROJECT_STORAGE_CHUNK_MAX_BYTES - 4));
const GENERATION_PREFIX = /^k1w1_project_data__chunk__[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}__$/i;

type ChunkManifest = {
  type: typeof MANIFEST_TYPE;
  version: 1 | 2;
  chunkCount: number;
  chunkKeyPrefix: string;
  chunkBytes: number[];
  totalBytes: number;
};

export class ProjectStorageReadError extends Error {
  constructor(
    readonly code: "unreadable" | "corrupt" | "key-unavailable" | "unsupported-version",
    message: string,
  ) {
    super(message);
    this.name = "ProjectStorageReadError";
  }
}

const corrupt = () => new ProjectStorageReadError(
  "corrupt", "Gespeicherter Projektstand ist beschaedigt oder unvollstaendig.",
);

function parseManifest(root: string | null): ChunkManifest | null {
  if (root === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(root);
  } catch {
    return null; // Legacy project payloads are validated by the caller.
  }
  if (typeof value !== "object" || value === null || !("type" in value) || value.type !== MANIFEST_TYPE) {
    return null;
  }
  const manifest = value as Partial<ChunkManifest>;
  if (manifest.version !== 1 && manifest.version !== 2) {
    throw new ProjectStorageReadError("unsupported-version", "Der gespeicherte Projektstand benötigt eine neuere Speicherversion.");
  }
  const { chunkCount, chunkKeyPrefix, chunkBytes, totalBytes } = manifest;
  if (
    typeof chunkKeyPrefix !== "string" ||
    (manifest.version === 1
      ? chunkKeyPrefix !== PROJECT_STORAGE_CHUNK_KEY_PREFIX
      : !GENERATION_PREFIX.test(chunkKeyPrefix)) ||
    typeof chunkCount !== "number" || !Number.isInteger(chunkCount) ||
    chunkCount < 1 || chunkCount > MAX_CHUNK_COUNT ||
    !Array.isArray(chunkBytes) || chunkBytes.length !== chunkCount ||
    chunkBytes.some((bytes) => !Number.isInteger(bytes) || bytes < 1 || bytes > PROJECT_STORAGE_CHUNK_MAX_BYTES) ||
    totalBytes !== chunkBytes.reduce((sum, bytes) => sum + bytes, 0) ||
    totalBytes > PROJECT_STORAGE_HARD_LIMIT_BYTES
  ) {
    throw corrupt();
  }
  return manifest as ChunkManifest;
}

function chunkKeys(manifest: ChunkManifest): string[] {
  return Array.from({ length: manifest.chunkCount }, (_, index) => manifest.chunkKeyPrefix + index);
}

async function readChunks(manifest: ChunkManifest): Promise<string> {
  const keys = chunkKeys(manifest);
  const entries = new Map(await AsyncStorage.multiGet(keys));
  return keys.map((key, index) => {
    const chunk = entries.get(key);
    if (typeof chunk !== "string" || getUtf8ByteSize(chunk) !== manifest.chunkBytes[index]) throw corrupt();
    return chunk;
  }).join("");
}

const isHighSurrogateCodeUnit = (value: number): boolean => value >= 0xd800 && value <= 0xdbff;
const chunkPayloadByBytes = (payload: string, maxBytes: number): string[] => {
  if (payload.length === 0) return [""];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < payload.length) {
    let next = Math.min(payload.length, cursor + maxBytes);
    if (getUtf8ByteSize(payload.slice(cursor, next)) > maxBytes) {
      let low = cursor + 1;
      let high = next;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const bytes = getUtf8ByteSize(payload.slice(cursor, mid));
        if (bytes <= maxBytes) {
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      next = high;
    }
    if (
      next < payload.length &&
      next > cursor &&
      isHighSurrogateCodeUnit(payload.charCodeAt(next - 1))
    ) {
      next -= 1;
    }
    if (next === cursor) {
      throw new Error("Projekt-Payload konnte nicht sicher in Storage-Chunks aufgeteilt werden.");
    }
    chunks.push(payload.slice(cursor, next));
    cursor = next;
  }
  return chunks;
};

export async function readProjectPayload(): Promise<{ payload: string | null; activeKeys: string[] }> {
  const root = await AsyncStorage.getItem(PROJECT_STORAGE_KEY);
  if (root !== null && getUtf8ByteSize(root) > PROJECT_STORAGE_HARD_LIMIT_BYTES) throw corrupt();
  const manifest = parseManifest(root);
  if (!manifest) return { payload: root, activeKeys: [] };
  return { payload: await readChunks(manifest), activeKeys: chunkKeys(manifest) };
}

export async function pruneProjectChunks(activeKeys: string[]): Promise<void> {
  try {
    const active = new Set(activeKeys);
    const keys = await AsyncStorage.getAllKeys();
    const stale = keys.filter((key) => key.startsWith(PROJECT_STORAGE_CHUNK_KEY_PREFIX) && !active.has(key));
    if (stale.length) await AsyncStorage.multiRemove(stale);
  } catch {
    // The root already determines the active state. Cleanup can be retried on next load/save.
    logger.warn("[projectStorage] Alte Storage-Chunks konnten noch nicht bereinigt werden.");
  }
}

export async function writeProjectPayload(payload: string): Promise<void> {
  const totalBytes = getUtf8ByteSize(payload);
  if (totalBytes <= PROJECT_STORAGE_CHUNK_MAX_BYTES) {
    await AsyncStorage.setItem(PROJECT_STORAGE_KEY, payload);
    await pruneProjectChunks([]);
    return;
  }

  const chunks = chunkPayloadByBytes(payload, PROJECT_STORAGE_CHUNK_MAX_BYTES);
  const manifest: ChunkManifest = {
    type: MANIFEST_TYPE,
    version: 2,
    chunkCount: chunks.length,
    chunkKeyPrefix: PROJECT_STORAGE_CHUNK_KEY_PREFIX + uuidv4() + "__",
    chunkBytes: chunks.map(getUtf8ByteSize),
    totalBytes,
  };
  const keys = chunkKeys(manifest);
  await AsyncStorage.multiSet(keys.map((key, index) => [key, chunks[index]]));
  if (await readChunks(manifest) !== payload) throw corrupt();
  await AsyncStorage.setItem(PROJECT_STORAGE_KEY, JSON.stringify(manifest));
  await pruneProjectChunks(keys);
}
