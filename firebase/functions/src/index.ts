import { setGlobalOptions } from "firebase-functions/v2";
import { defineString } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";

setGlobalOptions({
  region: defineString("BOARD_REGION"), memory: "256MiB", cpu: 0.25,
  concurrency: 1, minInstances: 0, maxInstances: 1,
});

const http = { timeoutSeconds: 15, cors: false };
export const ingest = onRequest({ ...http, serviceAccount: defineString("BOARD_INGEST_SERVICE_ACCOUNT") },
  (_req, res) => { res.set("Cache-Control", "private, no-store").sendStatus(403); });
export const owner = onRequest({ ...http, serviceAccount: defineString("BOARD_OWNER_SERVICE_ACCOUNT") },
  (_req, res) => { res.set("Cache-Control", "private, no-store").sendStatus(403); });
