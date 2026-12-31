import { httpHandler } from "./http.ts";
export { windowsApi } from "./windows-entry.ts";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { database, env } from "./core.ts";
import { cleanup } from "./maintenance.ts";
import { offline } from "./notices.ts";
import { dispatch, retries } from "./delivery.ts";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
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

const deliveryOptions = { serviceAccount: defineString("BOARD_DELIVERY_SERVICE_ACCOUNT"), timeoutSeconds: 45, retry: false };
export const delivery = onDocumentCreated({ ...deliveryOptions, document: "notices/{noticeId}" }, async event => {
  if (!env.BOARD_OWNER_UID || env.BOARD_PUSH_ENABLED !== "true" || !event.data?.get("nextAttemptAt")) return;
  try { await dispatch(database(), event.params.noticeId); }
  catch (error) {
    const category = error instanceof Error && "code" in error && typeof error.code === "number" ? "DB" :
      error instanceof TypeError ? "型" : error instanceof Error && error.message === "拒否" ? "接続設定" : "処理";
    throw new Error("通知の配信処理に失敗しました・" + category);
  }
});
export const retryDelivery = onDocumentCreated({ ...deliveryOptions, document: "retryJobs/{jobId}" }, async event => {
  if (!env.BOARD_OWNER_UID || !event.data) return;
  try {
    await dispatch(database(), event.data.get("noticeId"));
    await event.data.ref.delete();
  } catch { throw new Error("通知の再試行に失敗しました"); }
});

export const maintenance = onSchedule({
  serviceAccount: defineString("BOARD_MAINTENANCE_SERVICE_ACCOUNT"), schedule: "every 1 minutes", timeoutSeconds: 50, retryCount: 0,
}, async () => {
  if (!env.BOARD_OWNER_UID) return;
  const now = Date.now();
  try {
    const db = database();
    await offline(db, now);
    await retries(db, now, now + 35000);
    await cleanup(db, now, now + 40000);
  }
  catch { throw new Error("定期点検に失敗しました"); }
});
