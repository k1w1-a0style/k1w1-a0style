const { Buffer } = require("node:buffer");
const { createCipheriv, pbkdf2Sync, randomBytes } = require("node:crypto");
const { writeFileSync } = require("node:fs");

const file = process.argv[2];
if (!file) throw new Error("Provide the synthetic backup output path.");

const passphrase = "Foundation-Fixture-Automation-Only";
const salt = randomBytes(16);
const iv = randomBytes(12);
const iterations = 250_000;
const key = pbkdf2Sync(passphrase, salt, iterations, 32, "sha256");
const exportDate = new Date().toISOString();
const payload = {
  kind: "secret-snapshot",
  version: 1,
  exportDate,
  connections: {},
  tokens: {},
  ciSecrets: {},
  github: {},
};

const cipher = createCipheriv("aes-256-gcm", key, iv);
const ciphertext = Buffer.concat([
  cipher.update(JSON.stringify(payload), "utf8"),
  cipher.final(),
  cipher.getAuthTag(),
]);

writeFileSync(file, JSON.stringify({
  type: "k1w1-secure-backup",
  version: 1,
  scope: "secrets",
  exportDate,
  appVersion: "android-smoke",
  encryption: {
    algorithm: "AES-GCM",
    kdf: "PBKDF2-SHA-256",
    iterations,
    saltBase64: salt.toString("base64"),
    ivBase64: iv.toString("base64"),
  },
  ciphertextBase64: ciphertext.toString("base64"),
}));
