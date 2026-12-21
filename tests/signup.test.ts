import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { Scrypt } from "lucia";

// Exercise the real auth store and onboarding callback, with email transport disabled.
const providers =
  "data:text/javascript," +
  encodeURIComponent(`
const provider = (id) => ({ id, type: "email", name: "Fixture email", from: "test@example.com", maxAge: 3600, sendVerificationRequest: async () => { throw new Error("Live email disabled in signup tests"); } });
export const ResendOTPEmailVerification = provider("resend-email-verification");
export const ResendOTPPasswordReset = provider("resend-password-reset");
`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith("/convex/auth.ts") &&
      ["./ResendOTPEmailVerification", "./ResendOTPPasswordReset"].includes(
        specifier,
      )
    )
      return nextResolve(providers, context);
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && context.parentURL) {
        for (const extension of [".ts", ".js"]) {
          const url = new URL(specifier + extension, context.parentURL);
          if (existsSync(fileURLToPath(url)))
            return nextResolve(url.href, context);
        }
      }
      throw error;
    }
  },
});
const { store } = await import("../convex/auth.ts");
type Row = { _id: string; _creationTime: number; table: string } & Record<
  string,
  unknown
>;
function fixture() {
  const rows: Row[] = [];
  let sequence = 0;
  const add = (table: string, fields: Record<string, unknown>) => {
    const _id = `${table}:${++sequence}`;
    rows.push({ ...fields, _id, _creationTime: sequence, table });
    return _id;
  };
  const ctx = {
    auth: { getUserIdentity: async () => null },
    scheduler: { runAfter: async () => "scheduled" },
    db: {
      get: async (id: string) => rows.find((row) => row._id === id) ?? null,
      insert: async (table: string, fields: Record<string, unknown>) =>
        add(table, fields),
      patch: async (id: string, fields: Record<string, unknown>) =>
        Object.assign(rows.find((row) => row._id === id)!, fields),
      query(table: string) {
        const filters: Array<[string, unknown]> = [];
        const index = {
          eq: (field: string, value: unknown) => {
            filters.push([field, value]);
            return index;
          },
        };
        const matches = () =>
          rows.filter(
            (row) =>
              row.table === table &&
              filters.every(([field, value]) => row[field] === value),
          );
        const query = {
          withIndex: (
            _name: string,
            callback: (q: typeof index) => unknown,
          ) => {
            callback(index);
            return query;
          },
          collect: async () => matches(),
          first: async () => matches()[0] ?? null,
          unique: async () => {
            const found = matches();
            assert.ok(found.length <= 1);
            return found[0] ?? null;
          },
        };
        return query;
      },
    },
  };
  const signup = async (password = "Signup fixture password") =>
    await (
      store as unknown as {
        _handler: (
          ctx: unknown,
          args: unknown,
        ) => Promise<{ account: Row; user: Row }>;
      }
    )._handler(ctx, {
      args: {
        type: "createAccountFromCredentials",
        provider: "password",
        account: { id: "signup@example.com", secret: password },
        profile: { email: "signup@example.com" },
        shouldLinkViaEmail: true,
        shouldLinkViaPhone: false,
      },
    });
  return { rows, add, signup };
}

describe("signup with compatible password hashing", () => {
  it("creates a pending member and onboarding record without granting email verification", async () => {
    const { rows, signup } = fixture();
    const { user, account } = await signup();
    assert.equal(user.onboardingStatus, "pending");
    assert.deepEqual(user.roles, ["member"]);
    assert.equal(user.emailVerificationTime, undefined);
    assert.equal(account.emailVerified, undefined);
    assert.equal(rows.filter((row) => row.table === "authSessions").length, 0);
    assert.equal(rows.filter((row) => row.table === "onboarding").length, 1);
    assert.equal(
      await new Scrypt().verify(
        account.secret as string,
        "Signup fixture password",
      ),
      true,
    );
    assert.equal((await signup()).user._id, user._id);
    assert.equal(rows.filter((row) => row.table === "users").length, 1);
    assert.equal(rows.filter((row) => row.table === "onboarding").length, 1);
    await assert.rejects(signup("Wrong signup fixture password"));
  });

  it("preserves imported-account identity, roles, contacts, and completed onboarding", async () => {
    const { rows, add, signup } = fixture();
    const userId = add("users", {
      email: ["signup@example.com"],
      role: "staff",
      roles: ["staff"],
      status: "active",
    });
    add("onboarding", {
      user: userId,
      currentStep: "complete",
      completedAt: 42,
    });
    const contactId = add("studentContacts", {
      inviteEmail: "Signup@Example.com",
      student: "student:1",
      canManage: true,
    });
    const { user, account } = await signup();
    assert.equal(user._id, userId);
    assert.deepEqual(user.roles, ["staff"]);
    assert.equal(user.onboardingStatus, "complete");
    assert.equal(user.onboardingCompletedAt, 42);
    assert.equal(account.emailVerified, undefined);
    assert.equal(rows.find((row) => row._id === contactId)?.user, userId);
    assert.equal(
      rows.find((row) => row._id === contactId)?.inviteEmail,
      undefined,
    );
    assert.equal(rows.filter((row) => row.table === "users").length, 1);
  });
});
