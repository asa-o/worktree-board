import { getAuth } from "firebase-admin/auth";
import { database } from "../src/core.ts";
import { checkHosts, uid } from "../../test/demo.ts";
import { setTimeout } from "node:timers/promises";

export async function verifyRevocation() {
  checkHosts();
  database();
  await setTimeout(1100);
  await getAuth().revokeRefreshTokens(uid);
}
