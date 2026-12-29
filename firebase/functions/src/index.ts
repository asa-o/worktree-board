import { httpHandler } from "./http.ts";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { database, env } from "./core.ts";
import { cleanup } from "./maintenance.ts";
import { offline } from "./notices.ts";
import { setGlobalOptions } from "firebase-functions/v2";
import { defineString } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";

setGlobalOptions({
  region: defineString("BOARD_REGION"), memory: "256MiB", cpu: 0.25,
  concurrency: 1, minInstances: 0, maxInstances: 1,
});

const http = { timeoutSeconds: 15, cors: false };
export const ingest = onRequest({ ...http, serviceAccount: defineString("BOARD_INGEST_SERVICE_ACCOUNT") }, httpHandler(false));
export const owner = onRequest({ ...http, serviceAccount: defineString("BOARD_OWNER_SERVICE_ACCOUNT") }, httpHandler(true));

export const maintenance = onSchedule({
  serviceAccount: defineString("BOARD_MAINTENANCE_SERVICE_ACCOUNT"), schedule: "every 1 minutes", timeoutSeconds: 50, retryCount: 0,
}, async () => {
  if (!env.BOARD_OWNER_UID) return;
  const now = Date.now();
  try {
    const db = database();
    await offline(db, now);
    await cleanup(db, now, now + 40000);
  }
  catch { throw new Error("定期点検に失敗しました"); }
});
