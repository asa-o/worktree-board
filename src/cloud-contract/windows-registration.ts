import { z } from "zod";
import { alias, digest, id, time, unique } from "./sync.ts";
import { access } from "./windows.ts";
import { graphRead, pageRequest, pageResult } from "./reader.ts";
import { viewerEmail, viewerLimit } from "./viewers.ts";

export const secret = z.string().regex(/^[\w-]{43}$/);
export const proof = z.strictObject({ pc: id, generation: z.int().positive(), secret });
export type Proof = z.infer<typeof proof>;
export const proposal = z.strictObject({
  pc: id, name: alias, digest, text: z.boolean(), history: z.boolean(),
  slots: z.array(z.strictObject({ slot: id, project: alias, match: digest.nullable() })).max(16),
}).refine(p => unique(p.slots.map(s => s.slot)));
export type Proposal = z.infer<typeof proposal>;
export const requestInfo = z.strictObject({
  ticket: id, expiresAt: time, name: alias, projects: z.array(alias).max(16), text: z.boolean(), history: z.boolean(),
  email: viewerEmail.optional(),
});
export type RequestInfo = z.infer<typeof requestInfo>;
export const registration = z.strictObject({
  pc: id, generation: z.int().positive(), grants: z.array(access).max(16), revision: z.int().positive(),
});
export type Registration = z.infer<typeof registration>;
export const received = z.strictObject({ generation: z.int().positive(), digest, status: z.string().max(32) });
const invitation = z.strictObject({ id, email: viewerEmail, expiresAt: time });
export const links = z.array(z.union([invitation, invitation.extend({ pc: id, name: alias })])).max(viewerLimit);
export type Links = z.infer<typeof links>;
export const adminInfo = z.strictObject({
  first: z.boolean(), matchKey: secret.nullable(), pending: z.array(requestInfo).max(20),
  links: links.optional(), remoteEmail: viewerEmail.optional(),
});
export const regAction = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("info"), proof: proof.optional(), accounts: z.literal(true).optional() }),
  z.strictObject({ op: z.literal("invite"), proof, email: viewerEmail }),
  z.strictObject({ op: z.literal("unlink"), proof, id, pc: id.nullable() }),
  // 0.1.1 は空の一覧で解除する。新しいクライアントは端末登録を共有対象と独立に保持する。
  z.strictObject({ op: z.literal("begin"), ticket: id, plan: proposal, proof: proof.optional(), code: secret.optional(),
    keepDevice: z.boolean().optional() }),
  z.strictObject({ op: z.literal("approve"), ticket: id, proof, email: viewerEmail.optional() }),
  z.strictObject({ op: z.literal("finish"), ticket: id, proof }),
  z.strictObject({ op: z.literal("session"), proof }),
  z.strictObject({ op: z.literal("pulse"), proof }),
  z.strictObject({ op: z.literal("submit"), proof, slot: id, bytes: z.base64().max(699052) }),
  z.strictObject({ op: z.literal("graph"), query: graphRead }),
  z.strictObject({ op: z.literal("claim"), proof }),
  z.strictObject({ op: z.literal("answer"), proof, ticket: pageRequest, result: pageResult }),
]);
export type RegAction = z.infer<typeof regAction>;
export const receiptInfo = requestInfo.extend({ approved: z.boolean() });
export const ack = z.strictObject({ ok: z.literal(true) });
