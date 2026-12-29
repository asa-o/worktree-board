import assert from "node:assert/strict";
import { demo } from "../../src/cloud-contract/environment.ts";

export const origin = "http://127.0.0.1:15000";
export const api = "http://127.0.0.1:15001/" + demo + "/asia-northeast1/";
export const auth = "http://127.0.0.1:19099";
export const firestore = "http://127.0.0.1:18080/v1/projects/" + demo + "/databases/(default)/documents";
export const uid = "demo-owner-only";

export function checkHosts() {
  const env = process.env;
  assert.equal(env.GCLOUD_PROJECT, demo);
  assert.equal(env.FIRESTORE_EMULATOR_HOST, "127.0.0.1:18080");
  assert.equal(env.FIREBASE_AUTH_EMULATOR_HOST, "127.0.0.1:19099");
}
