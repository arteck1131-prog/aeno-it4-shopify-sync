import test from "node:test";
import assert from "node:assert/strict";
import { retryTransient, transientHttpError } from "./aeno-ro-retry.mjs";

test("transient timeout is retried and then succeeds", async () => {
  let attempts = 0;
  const value = await retryTransient(async () => {
    attempts += 1;
    if (attempts < 3) throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    return "ok";
  }, { attempts: 3, sleep: async () => {} });
  assert.equal(value, "ok");
  assert.equal(attempts, 3);
});

test("permanent error is not retried", async () => {
  let attempts = 0;
  await assert.rejects(retryTransient(async () => {
    attempts += 1;
    throw new Error("permanent");
  }, { attempts: 3, sleep: async () => {} }), /permanent/);
  assert.equal(attempts, 1);
});

test("temporary upstream status is retried", async () => {
  let attempts = 0;
  await retryTransient(async () => {
    attempts += 1;
    if (attempts === 1) throw transientHttpError(503);
    return true;
  }, { attempts: 2, sleep: async () => {} });
  assert.equal(attempts, 2);
});
