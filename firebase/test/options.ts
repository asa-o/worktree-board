import assert from "node:assert/strict";
import test from "node:test";
import * as functions from "../functions/src/index.ts";

test("全関数を第2世代・初期割り当て・専用実行権限に固定", () => {
  for (const [key, fn] of Object.entries(functions)) {
    const e = fn.__endpoint;
    assert.equal(e.platform, "gcfv2");
    assert.equal(e.availableMemoryMb, 256);
    assert.equal(e.cpu, 0.25);
    assert.equal(e.concurrency, 1);
    assert.equal(e.minInstances, 0);
    assert.equal(e.maxInstances, 1);
    assert.match(JSON.stringify(e.region), /BOARD_REGION/);
    const role = key === "retryDelivery" ? "DELIVERY" : key === "windowsApi" ? "OWNER" : key.toUpperCase();
    assert.ok(JSON.stringify(e.serviceAccountEmail).includes("BOARD_" + role + "_SERVICE_ACCOUNT"));
    if ("eventTrigger" in e) assert.equal(e.eventTrigger?.retry, false);
  }
});
