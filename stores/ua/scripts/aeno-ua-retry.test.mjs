import test from "node:test";
import assert from "node:assert/strict";
import { retryTransient, transientHttpError } from "./aeno-ua-retry.mjs";

test("UA retries temporary reads", async () => {
  let attempts = 0;
  const result = await retryTransient(async () => {
    attempts += 1;
    if (attempts < 3) throw transientHttpError(503);
    return "ok";
  }, { sleep: async () => {} });
  assert.equal(result, "ok");
  assert.equal(attempts, 3);
});

test("UA does not retry permanent failures", async () => {
  let attempts = 0;
  await assert.rejects(retryTransient(async () => {
    attempts += 1;
    throw new Error("permanent");
  }, { sleep: async () => {} }), /permanent/);
  assert.equal(attempts, 1);
});
