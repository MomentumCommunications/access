import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { describe, it } from "node:test";
import { Scrypt } from "lucia";
import { Password } from "@convex-dev/auth/providers/Password";
import { passwordCrypto } from "../convex/lib/password-crypto.ts";

// These are synthetic fixtures. Never read or log real passwords or auth records.
const legacy = new Scrypt();

describe("Convex Auth password compatibility", () => {
  it("verifies existing Lucia passwords, including Unicode normalization", async () => {
    for (const password of [
      "signup fixture password",
      "Caf\u00e9 fixture \u{1f483}",
      "\uff26\uff49\uff58\uff54\uff55\uff52\uff45 password",
    ]) {
      const stored = await legacy.hash(password);
      assert.equal(await passwordCrypto.verifySecret(password, stored), true);
      assert.equal(
        await passwordCrypto.verifySecret(password.normalize("NFKC"), stored),
        true,
      );
      assert.equal(
        await passwordCrypto.verifySecret(`${password}!`, stored),
        false,
      );
    }
  });

  it("creates hashes the original provider can verify, preserving rollback compatibility", async () => {
    const password = "New signup fixture password";
    const stored = await passwordCrypto.hashSecret(password);
    assert.match(stored, /^[0-9a-f]{32}:[0-9a-f]{128}$/);
    assert.equal(await legacy.verify(stored, password), true);
    assert.equal(
      await legacy.verify(stored, "Incorrect fixture password"),
      false,
    );
  });

  it("matches native scrypt with the exact existing parameters and textual salt", async () => {
    const password = "Unicode \uff21\uff22\uff23 fixture";
    const stored = await passwordCrypto.hashSecret(password);
    const [salt, key] = stored.split(":");
    const nativeKey = scryptSync(password.normalize("NFKC"), salt, 64, {
      N: 16384,
      r: 16,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    }).toString("hex");
    assert.equal(key, nativeKey);
  });

  it("generates a fresh salt for each password hash", async () => {
    const first = await passwordCrypto.hashSecret("Salt fixture password");
    const second = await passwordCrypto.hashSecret("Salt fixture password");
    assert.notEqual(first.split(":")[0], second.split(":")[0]);
    assert.equal(
      await passwordCrypto.verifySecret("Salt fixture password", first),
      true,
    );
    assert.equal(
      await passwordCrypto.verifySecret("Salt fixture password", second),
      true,
    );
  });

  it("rejects malformed stored values without throwing", async () => {
    for (const stored of [
      "",
      "plaintext",
      "salt:key",
      "0".repeat(32) + ":" + "z".repeat(128),
      "0".repeat(32) + ":" + "0".repeat(126),
      "0".repeat(32) + ":" + "0".repeat(128) + ":extra",
    ]) {
      assert.equal(
        await passwordCrypto.verifySecret("Fixture password", stored),
        false,
      );
    }
  });

  it("uses the supported Password provider crypto override for creation and verification", async () => {
    const provider = Password({ crypto: passwordCrypto }) as unknown as {
      options: { crypto: typeof passwordCrypto };
    };
    const stored = await provider.options.crypto.hashSecret(
      "Provider fixture password",
    );
    assert.equal(
      await provider.options.crypto.verifySecret(
        "Provider fixture password",
        stored,
      ),
      true,
    );
    assert.equal(
      await provider.options.crypto.verifySecret(
        "Wrong fixture password",
        stored,
      ),
      false,
    );
  });
});
