import { Buffer } from "buffer";
import * as sealedBoxModule from "tweetnacl-sealedbox-js";

type SodiumRuntime = {
  ready: Promise<void>;
  crypto_box_seal?: (message: Uint8Array, publicKey: Uint8Array) => Uint8Array;
};

type SodiumModule = SodiumRuntime & { default?: SodiumRuntime };

type SealedBoxRuntime = {
  seal?: (message: Uint8Array, publicKey: Uint8Array) => Uint8Array;
  default?: {
    seal?: (message: Uint8Array, publicKey: Uint8Array) => Uint8Array;
  };
};

const isReactNativeRuntime = (): boolean =>
  typeof navigator !== "undefined" && navigator.product === "ReactNative";

function loadSodium(): SodiumRuntime {
  // Use the CommonJS export, which loads the compiled sodium package as a dependency.
  const mod = require("libsodium-wrappers-sumo") as SodiumModule;
  return mod.default ?? mod;
}

const resolveReactNativeSeal = (): ((message: Uint8Array, publicKey: Uint8Array) => Uint8Array) => {
  const mod = sealedBoxModule as unknown as SealedBoxRuntime;
  const seal = mod.seal ?? mod.default?.seal;
  if (typeof seal !== "function") {
    throw new Error("tweetnacl-sealedbox-js seal ist nicht verfuegbar.");
  }
  return seal;
};

export const ensureBuffer = () => {
  if (typeof Buffer === "undefined" || typeof Buffer.from !== "function") {
    throw new Error(
      '❌ Buffer polyfill fehlt oder ist unvollständig. Bitte "buffer" Package installieren: npm install buffer',
    );
  }
};

export const encodeGitHubFileContent = (content: string): string => {
  ensureBuffer();
  const trimmed = (content ?? "").toString();
  if (trimmed.startsWith("base64:")) {
    return trimmed.slice("base64:".length).trim();
  }
  return Buffer.from(trimmed, "utf8").toString("base64");
};

export const encryptSecret = async (publicKey: string, value: string): Promise<string> => {
  ensureBuffer();

  const messageBytes = Buffer.from(value, "utf8");
  const keyBytes = Buffer.from(publicKey, "base64");

  if (isReactNativeRuntime()) {
    const seal = resolveReactNativeSeal();
    const encryptedBytes = seal(messageBytes, keyBytes);
    return Buffer.from(encryptedBytes).toString("base64");
  }

  const sodium = loadSodium();
  await sodium.ready;
  if (!sodium.crypto_box_seal) {
    throw new Error("libsodium crypto_box_seal ist nicht verfügbar.");
  }

  const encryptedBytes = sodium.crypto_box_seal(messageBytes, keyBytes);
  return Buffer.from(encryptedBytes).toString("base64");
};
