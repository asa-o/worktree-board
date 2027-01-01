import { randomUUID } from "node:crypto";
import type { TLSSocket } from "node:tls";
import { z } from "zod";
import { standard } from "../cloud-contract/automatic.ts";
import { graphRead, noticesRead, timelineRead } from "../cloud-contract/reader.ts";
import { alias, digest, id, limit, time, unique } from "../cloud-contract/sync.ts";
import type { Access } from "../cloud-contract/windows.ts";

export const entry = z.strictObject({ slot: id, project: alias, text: z.boolean(), history: z.boolean(), epoch: z.int().positive() });
export type Entry = z.infer<typeof entry>;
export function grant(pc: string, recipient: string, item: Entry): Access {
  const { fields, options } = standard(item.slot, [...item.text ? ["text" as const] : [], ...item.history ? ["history" as const] : []]);
  return { pc, boardId: recipient, generation: 1, slot: item.slot, epoch: item.epoch, fields, options };
}

export const query = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("timeline"), input: timelineRead }),
  z.strictObject({ kind: z.literal("notices"), input: noticesRead }),
  z.strictObject({ kind: z.literal("graph"), input: graphRead }),
]);
export type Query = z.infer<typeof query>;
const frame = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("catalog"), pc: id, recipient: id,
    slots: z.array(entry).max(16).refine(list => unique(list.map(v => v.slot))) }),
  z.strictObject({ kind: z.literal("snapshot"), slot: id, value: z.unknown(),
    head: z.strictObject({ id: digest, expiresAt: time }).nullable() }),
  z.strictObject({ kind: z.literal("pending"), slot: id }),
  z.strictObject({ kind: z.literal("beat") }),
  z.strictObject({ kind: z.literal("refresh") }),
  z.strictObject({ kind: z.literal("read"), request: id, query }),
  z.strictObject({ kind: z.literal("reply"), request: id, value: z.unknown() }),
]);
type Frame = z.infer<typeof frame>;
export type Update = Extract<Frame, { kind: "catalog" | "snapshot" | "pending" | "beat" }>;
export type Channel = ReturnType<typeof channel>;

// ネットワークに公開する読み出しは上の3種類に限定。画面の IPC コマンドを受け付けない。
export function channel(socket: TLSSocket, receive: (message: Update) => void, refresh: () => void,
  answer: (query: Query) => Promise<unknown>) {
  const requests = new Map<string, (value: unknown) => void>();
  let inFlight = 0, lastRefresh = 0, last = Date.now(), period = last, count = 0;
  const maximum = limit + 4096;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parts: Buffer[] = [], length = 0;
  function send(message: Frame) {
    if (socket.destroyed) return;
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > maximum || socket.writableLength > maximum * 16) { socket.destroy(); return; }
    socket.write(line);
  }
  function accept(bytes: Buffer) {
    const now = Date.now();
    if (now - period >= 1000) { count = 0; period = now; }
    if (++count > 64) throw new Error();
    const data = frame.parse(JSON.parse(decoder.decode(bytes)));
    last = now;
    if (data.kind === "refresh") {
      if (now - lastRefresh >= 2000) { lastRefresh = now; refresh(); }
    } else if (data.kind === "reply") {
      requests.get(data.request)?.(data.value);
    } else if (data.kind === "read") {
      if (++inFlight > 4) throw new Error();
      void answer(data.query).catch(() => null).then(value => {
        inFlight--;
        send({ kind: "reply", request: data.request, value: value ?? null });
      }).catch(() => socket.destroy());
    } else receive(data);
  }
  socket.on("data", (chunk: Buffer) => {
    try {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end === -1 ? undefined : end);
        length += part.length;
        if (length >= maximum || parts.length > 1024) throw new Error();
        parts.push(part);
        if (end === -1) break;
        accept(Buffer.concat(parts, length));
        length = 0;
        parts = [];
        start = end + 1;
      }
    } catch { socket.destroy(); }
  });
  const pulse = setInterval(() => {
    if (Date.now() - last >= 180000 || Date.now() < last) socket.destroy();
    else send({ kind: "beat" });
  }, 30000);
  socket.once("close", () => {
    clearInterval(pulse);
    for (const finish of requests.values()) finish(null);
  });
  return {
    send,
    async read(input: Query) {
      if (socket.destroyed || requests.size >= 4) throw new Error();
      const request = randomUUID();
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => finish(null), 5500);
        function finish(value: unknown) {
          clearTimeout(timer);
          requests.delete(request);
          if (value == null) reject(new Error("相手の PC に接続できません。"));
          else resolve(value);
        }
        requests.set(request, finish);
        send({ kind: "read", query: input, request });
      });
    },
  };
}
