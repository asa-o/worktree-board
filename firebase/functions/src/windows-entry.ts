import { defineString } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";
import { windowsHandler } from "./windows-api.ts";

// 既存の Web 配備と分離した Windows 専用の入口。同じ関数名と設定を通常の配備でも維持する。
export const windowsApi = onRequest({
  region: defineString("BOARD_REGION"), memory: "256MiB", cpu: 0.25, concurrency: 1, minInstances: 0, maxInstances: 1,
  serviceAccount: defineString("BOARD_OWNER_SERVICE_ACCOUNT"), timeoutSeconds: 15, cors: false,
}, windowsHandler);
