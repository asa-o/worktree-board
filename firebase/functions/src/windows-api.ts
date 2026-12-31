import { z, ZodError } from "zod";
import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getAuth } from "firebase-admin/auth";
import { id } from "../../../src/cloud-contract/sync.ts";
import { regAction } from "../../../src/cloud-contract/windows-registration.ts";
import { database, env, Refusal } from "./core.ts";
import { register } from "./windows-registration.ts";

const body = z.strictObject({ boardId: id, action: regAction });
export async function windowsHandler(req: Request, res: Response) {
  res.set("Cache-Control", "no-store");
  res.set("X-Board-Windows", "3");
  try {
    if (req.method !== "POST" || req.path !== "/" || req.get("Origin") || !req.is("application/json") ||
        req.rawBody.length > 720000 || !env.BOARD_OWNER_UID) throw new Refusal();
    const { action, boardId } = body.parse(req.body);
    const db = database();
    const device = ["session", "submit", "pulse", "claim", "answer"].includes(action.op);
    const bearer = /^Bearer ([^\s]+)$/.exec(req.get("Authorization") ?? "")?.[1];
    if (!device && !bearer) throw new Refusal(401);
    const user = device ? null :
      await getAuth().verifyIdToken(bearer!, true)
        .catch(() => { throw new Refusal(401); });
    res.json(await register(db, boardId, env.BOARD_OWNER_UID, user, action));
  } catch (e) {
    res.status(e instanceof Refusal ? e.status : e instanceof ZodError ? 400 : 503).json({ ok: false });
  }
}
