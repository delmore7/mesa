import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, CONTRACT_VERSION, WorkflowClient } from "../src/index.ts";

test("generated client pins the contract version and exposes operations", () => {
  assert.match(CONTRACT_VERSION, /^\d+\.\d+\.\d+/);
  const client = new WorkflowClient({ baseUrl: "http://127.0.0.1:9" });
  for (const method of [
    "startInstance",
    "approveTask",
    "addSignatory",
    "createDictionary",
    "updateDictionaryItem",
    "terminateInstance",
    "requeueOutboxEntry",
    "listDefinitions",
    "publishFormVersion",
    "urgeInstance",
  ]) {
    assert.equal(typeof client[method], "function", `missing ${method}`);
  }
});

test("api errors carry the contract problem codes", async () => {
  const calls = [];
  const fetchMock = (async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ code: "FORM_VALIDATION_FAILED", message: "bad form" }), {
      status: 422,
      headers: { "content-type": "application/json" },
    });
  });
  const client = new WorkflowClient({ baseUrl: "http://sdk.test", fetch: fetchMock });
  await assert.rejects(
    () => client.startInstance({ definitionKey: "x", formData: {} }),
    (error) => error instanceof ApiError && error.code === "FORM_VALIDATION_FAILED" && error.status === 422,
  );
  const call = calls[0];
  assert.equal(call.init.method, "POST");
  assert.ok(call.url.includes("/v1/instances"));
});
