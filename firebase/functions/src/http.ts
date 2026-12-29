import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import type { Request } from "firebase-functions/v2/https";
import { z } from "zod";
import { decode, limit } from "../../../src/cloud-contract/sync.ts";
import { authenticate, authorize, database, env, Refusal, type Stored } from "./core.ts";
import { ownerRoute } from "./owner.ts";

export function checkOwner(uid: string, token: DecodedIdToken, fresh: boolean, now: number) {
  if (!uid || uid !== token.uid || token.firebase.sign_in_provider !== "google.com") throw new Refusal();
  const age = now - token.auth_time * 1000;
  if (fresh && !(age >= -5000 && age <= 300000)) throw new Refusal(428);
}

async function request(req: Request, owner: boolean) {
  if (!env.BOARD_OWNER_UID) throw new Refusal();
  const bearer = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? "")?.[1];
  if (!bearer) throw new Refusal(401);
  const db = database();
  if (req.method === "POST") {
    if (!req.is("application/json")) throw new Refusal(415);
    if (req.rawBody.length > (owner ? 16384 : limit)) throw new Refusal(413);
  }
  if (owner) {
    const token = await getAuth().verifyIdToken(bearer, true).catch(() => { throw new Refusal(401); });
    const now = Date.now();
    checkOwner(env.BOARD_OWNER_UID, token, req.method !== "GET" && req.path !== "/v1/notices/read", now);
    return ownerRoute(req.method, req.path, req.body, req.query, now);
  }
  if (req.method !== "POST" || req.path !== "/v1/sync") throw new Refusal(404);
  const packet = decode(req.rawBody);
  if (!packet) throw new Refusal(400);
  const pc = (await db.collection("devices").doc(packet.deviceId).get()).data() as Stored | undefined;
  authenticate(pc, bearer, packet);
  authorize(pc, packet);
  throw new Refusal(503);
}

export function httpHandler(owner: boolean) {
  return async (req: Request, res: import("firebase-functions/v2/https").Response) => {
    res.set("Cache-Control", "private, no-store");
    if (owner) {
      if (!req.headers.origin || req.headers.origin !== env.BOARD_WEB_ORIGIN) { res.sendStatus(403); return; }
      res.set("Access-Control-Allow-Origin", env.BOARD_WEB_ORIGIN).set("Vary", "Origin");
      if (req.method === "OPTIONS") {
        res.set("Access-Control-Allow-Methods", "GET, POST").set("Access-Control-Allow-Headers", "Authorization, Content-Type");
        res.sendStatus(204);
        return;
      }
    } else if (req.headers.origin) { res.sendStatus(403); return; }
    try { res.json(await request(req, owner)); }
    catch (e) { res.sendStatus(e instanceof Refusal ? e.status : e instanceof z.ZodError ? 400 : 503); }
  };
}
