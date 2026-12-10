/**
 * The first admin, made from what the setup held: what happens when it can't be, and that the setup's own password
 * rule never accepts a password the sign-in would refuse.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { t } from "elysia";
import { Value } from "@sinclair/typebox/value";
import { env } from "@/env";
import { hashPassword } from "@/lib/password-hash";
import { settleFirstAdmin } from "@/services/first-admin";
import { holdFirstAdmin, takeFirstAdmin } from "@/setup/pending-admin";
import { currentSetupKey, retireSetupKey, setupKeyPath } from "@/setup/setup-key";
import { PASSWORD_RULE, passwordProblem } from "@/shared/account-rules";
import { UserStore } from "@/stores/user-store";
import { call } from "./harness";

describe("the admin the setup held", () => {
  test("one that can't be made leaves the keyed /setup open, rather than a server nobody can manage", async () => {
    // The settings are saved by now, so a restart won't run the setup again: the fallback is the way in
    const insert = spyOn(UserStore, "insertFirstAdmin").mockImplementation(async () => {
      throw new Error("disk I/O error");
    });
    const count = spyOn(UserStore, "count").mockResolvedValue(0);
    try {
      holdFirstAdmin({ username: "held", passwordHash: "not a real hash" });
      await settleFirstAdmin();
      expect(insert).toHaveBeenCalledTimes(1);
      const key = currentSetupKey();
      expect(key).not.toBeNull();
      const file = setupKeyPath(env.DATA_DIR);
      expect(readFileSync(file, "utf8").trim()).toBe(key!);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      // Handed over once: nothing is left held for a later boot step to make behind the fallback's back
      expect(takeFirstAdmin()).toBeNull();
    } finally {
      insert.mockRestore();
      count.mockRestore();
      retireSetupKey(env.DATA_DIR);
    }
  });
});

describe("a password's length", () => {
  test("is counted as the auth routes count it, so what the setup accepts always signs in", async () => {
    const schema = t.String({ ...PASSWORD_RULE });
    // Four emoji are eight UTF-16 units but four characters: whichever way one side counts, the other must agree
    for (const password of ["😀😀😀😀", "😀😀😀", "1234567", "12345678", "😀".repeat(100), "😀".repeat(101)]) {
      expect(passwordProblem(password) === null).toBe(Value.Check(schema, password));
    }

    const password = "😀😀😀😀";
    expect(passwordProblem(password)).toBeNull();
    const username = `emoji-${process.pid}`;
    await UserStore.insert({ username, passwordHash: await hashPassword(password), role: "reader" });
    expect((await call("POST", "/auth/api/login", { username, password })).status).toBe(200);
  });
});
