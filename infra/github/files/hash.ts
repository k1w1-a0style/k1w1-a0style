import { sha1 } from "@noble/hashes/legacy";
import { bytesToHex } from "@noble/hashes/utils";
import { Buffer } from "buffer";

export const encodeGitBlobContentSha = (content: string): string => {
  const text = (content ?? "").toString();
  const body = text.startsWith("base64:")
    ? Buffer.from(text.slice("base64:".length).trim(), "base64")
    : Buffer.from(text, "utf8");
  const header = Buffer.from(`blob ${body.length}\0`, "utf8");
  return bytesToHex(sha1.create().update(header).update(body).digest());
};
