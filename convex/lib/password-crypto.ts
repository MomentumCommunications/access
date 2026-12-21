import { constantTimeEqual } from "@oslojs/crypto/subtle";
import { decodeHex, encodeHexLowerCase } from "@oslojs/encoding";
import { scrypt } from "hash-wasm";

// Preserve Convex Auth / Lucia's exact scrypt parameters and salt:key format.
// WebAssembly avoids the JS implementation's overhead in the mutation runtime.
async function derivePasswordKey(password: string, salt: string) {
  return await scrypt({
    password: password.normalize("NFKC"),
    // Lucia hashes the hexadecimal salt as UTF-8 text, not decoded salt bytes.
    salt,
    costFactor: 16384,
    blockSize: 16,
    parallelism: 1,
    hashLength: 64,
    outputType: "binary",
  });
}

export const passwordCrypto = {
  async hashSecret(password: string) {
    const salt = encodeHexLowerCase(crypto.getRandomValues(new Uint8Array(16)));
    const key = await derivePasswordKey(password, salt);
    return `${salt}:${encodeHexLowerCase(key)}`;
  },
  async verifySecret(password: string, hash: string) {
    if (!/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(hash)) return false;
    const [salt, key] = hash.split(":");
    const actual = await derivePasswordKey(password, salt);
    return constantTimeEqual(actual, decodeHex(key));
  },
};
