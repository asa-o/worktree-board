import { claim, publish, storePage } from "./graphs.ts";
import { pageLimit } from "../../../src/cloud-contract/graph.ts";
import { receiveEvents } from "./timeline.ts";
import { decodeWire, eventLimit } from "../../../src/cloud-contract/progress.ts";
import { exchange, manage } from "./management.ts";
import { pairing } from "../../../src/cloud-contract/view.ts";
import { authenticate, type Stored } from "./core.ts";
import { isDeepStrictEqual } from "node:util";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import type { Request } from "firebase-functions/v2/https";
import { z } from "zod";
import { decode, limit } from "../../../src/cloud-contract/sync.ts";
import { database, env, Refusal } from "./core.ts";
import { boardDomain, demo, demoOrigin } from "../../../src/cloud-contract/environment.ts";
import { ingestPacket } from "./ingest.ts";
import { ownerRoute } from "./owner.ts";
import { attach, scope } from "./automatic.ts";
import { approve, connect } from "./connect.ts";
import { begin, finish, info, migrate, permitted, prove } from "./personal.ts";
import { subscriptions } from "./subscriptions.ts";
import { checkViewer, personalRef, viewers } from "./viewers.ts";

// 閲覧できる経路を列挙し、新しい管理用 GET が自動で公開されるのを防ぐ。
const readable = new Set(["/v1/access", "/v1/summary", "/v2/summary", "/v1/snapshots", "/v2/snapshots",
  "/v1/notices", "/v2/timeline", "/v2/pages"]);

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
    const reading = req.method === "GET" && (readable.has(req.path) || /^\/v2\/queries\/[^/]+$/.test(req.path));
    const viewing = reading || (req.method === "POST" && req.path === "/v2/queries");
    const root = env.BOARD_OWNER_UID;
    const data = (await personalRef(db, root).get()).data() as Parameters<typeof permitted>[2];
    const admin = permitted(root, token, data);
    if (data && !admin) throw new Refusal();
    if (admin && req.method === "GET" && req.path === "/v1/personal") return info(db, root, token, data);
    if (data && !viewing) {
      if (env.BOARD_MANAGEMENT_ENABLED === "false") throw new Refusal(503);
      if (req.path === "/v1/subscriptions" || req.path === "/v1/subscriptions/test") {
        return subscriptions(db, req.method, req.body, now, req.path.endsWith("/test"), token.uid, root);
      }
      if (req.method !== "POST") throw new Refusal();
      if (req.path === "/v1/notices/read") return ownerRoute(req.method, req.path, req.body, req.query, now);
      checkOwner(token.uid, token, true, now);
      if (req.path === "/v1/personal/approve") {
        if (env.BOARD_V2_ENABLED === "false") throw new Refusal(426);
        return approve(db, root, token, req.body, now);
      }
      if (req.path === "/v1/personal/begin") return begin(db, root, token, req.body, now);
      if (req.path === "/v1/personal/finish") return finish(db, root, token, req.body, now, req.get("X-Board-Session"));
      if (req.path === "/v2/session" && token.uid === root) return exchange(db, root, token.auth_time, req.body, now);
      throw new Refusal();
    }
    if (viewing && !admin) await checkViewer(db, env.BOARD_OWNER_UID, token);
    else checkOwner(data ? token.uid : root, token, !viewing, now);
    if (reading && req.path === "/v1/access") return { admin };
    if (!viewing) {
      if (env.BOARD_MANAGEMENT_ENABLED === "false") throw new Refusal(503);
      if (req.method === "POST" && req.path === "/v2/session") return exchange(db, token.uid, token.auth_time, req.body, now);
      if (req.method === "POST" && req.path === "/v1/personal/migrate") return migrate(db, root, req.body);
      await manage(db, token.uid, token.auth_time, req.get("X-Board-Session"), now);
      if (req.path === "/v1/viewers") return viewers(db, token, req.method, req.body);
    }
    if (req.path.startsWith("/v2/") && env.BOARD_V2_ENABLED === "false") throw new Refusal(426);
    return ownerRoute(req.method, req.path, req.body, req.query, now);
  }
  if (req.path.startsWith("/v2/") && env.BOARD_V2_ENABLED === "false") throw new Refusal(426);
  if (req.method === "POST" && req.path === "/v2/scope") return scope(db, env.BOARD_OWNER_UID, bearer, req.body);
  if (req.method === "POST" && req.path === "/v2/project") {
    if (env.BOARD_MANAGEMENT_ENABLED === "false") throw new Refusal(503);
    return attach(db, env.BOARD_OWNER_UID, bearer, req.body);
  }
  if (req.method === "POST" && req.path === "/v2/connect") {
    if (env.BOARD_MANAGEMENT_ENABLED === "false") throw new Refusal(503);
    return connect(db, env.BOARD_OWNER_UID, bearer, req.body, Date.now());
  }
  if (req.method === "POST" && req.path === "/v2/prove") {
    if (env.BOARD_MANAGEMENT_ENABLED === "false") throw new Refusal(503);
    return prove(db, env.BOARD_OWNER_UID, bearer, req.body, Date.now());
  }
  if (req.method === "POST" && req.path === "/v2/pair") {
    const data = pairing.parse(req.body);
    return db.runTransaction(async tx => {
      const pc = (await tx.get(db.doc("devices/" + data.deviceId))).data() as Stored | undefined;
      authenticate(pc, bearer, data);
      const grant = (await tx.get(db.doc("viewGrants/" + data.slot.slotId))).data();
      if (!pc.slots[data.slot.slotId] || !isDeepStrictEqual(data.slot, grant)) throw new Refusal();
      return { paired: true };
    });
  }
  if (req.method === "POST" && ["/v2/roots", "/v2/poll", "/v2/pages", "/v2/first"].includes(req.path)) {
    if (env.BOARD_HISTORY_ENABLED === "false") throw new Refusal(426);
    if (req.rawBody.length > pageLimit) throw new Refusal(413);
    if (req.path === "/v2/roots") return publish(db, req.body, bearer, Date.now());
    if (req.path === "/v2/poll") return claim(db, req.body, bearer, Date.now());
    return storePage(db, req.body, bearer, Date.now(), req.path === "/v2/first");
  }
  if (req.method === "POST" && req.path === "/v2/events") {
    if (req.rawBody.length > eventLimit) throw new Refusal(413);
    return receiveEvents(db, req.body, bearer, Date.now());
  }
  if (req.method === "POST" && req.path === "/v2/sync") {
    const p = decodeWire(req.rawBody);
    if (!p || p.v !== 2) throw new Refusal(400);
    return ingestPacket(db, p, bearer, req.rawBody);
  }
  if (req.method !== "POST" || req.path !== "/v1/sync") throw new Refusal(404);
  const packet = decode(req.rawBody);
  if (!packet) throw new Refusal(400);
  return ingestPacket(db, packet, bearer, req.rawBody);
}

function allowedOrigin(origin: string | undefined): origin is string {
  if (!origin || origin !== env.BOARD_WEB_ORIGIN) return false;
  if (origin === demoOrigin) return env.GCLOUD_PROJECT === demo;
  return origin.startsWith("https://") && boardDomain.safeParse(origin.slice("https://".length)).success;
}

export function httpHandler(owner: boolean) {
  return async (req: Request, res: import("firebase-functions/v2/https").Response) => {
    res.set("Cache-Control", "private, no-store");
    if (owner) {
      if (!allowedOrigin(req.headers.origin)) { res.sendStatus(403); return; }
      res.set("Access-Control-Allow-Origin", req.headers.origin).set("Vary", "Origin");
      if (req.method === "OPTIONS") {
        res.set("Access-Control-Allow-Methods", "GET, POST").set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Board-Session");
        res.sendStatus(204);
        return;
      }
    } else if (req.headers.origin) { res.sendStatus(403); return; }
    try { res.json(await request(req, owner)); }
    catch (e) {
      if (e instanceof Refusal && e.status === 429) res.set("Retry-After", "15");
      res.sendStatus(e instanceof Refusal ? e.status : e instanceof z.ZodError ? 400 : 503);
    }
  };
}
