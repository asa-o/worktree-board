import { fromShared } from "../../board-view/model.ts";
import { products, results, stages, states } from "../../board-view/labels.ts";
import { comparisonLabels } from "../../board-view/local.ts";
import type { SharedSlot } from "../reader.ts";
import { freshness } from "../freshness.ts";

export const normalize = (s: string) => s.normalize("NFKC").toLowerCase();

export function entries(slots: SharedSlot[], now: number) {
  return slots.flatMap(slot => {
    const source = freshness(slot, now);
    const fresh = source === "同期済み" || source === "この PC";
    if (!slot.view || Date.parse(slot.view.expiresAt) <= now) return [];
    return slot.view.rows.map(row => {
      const value = fromShared(slot.pc, slot.slot, row);
      const key = ["shared", slot.generation, slot.epoch, value.key].join("/");
      return { key, value, slot, row, source, fresh, version: slot.view!.version };
    });
  });
}
export type Entry = ReturnType<typeof entries>[number];

export function matchesShared({ slot: s, value: v, row: r }: Entry, scope: string, words: string[]) {
  if (scope !== "すべて" && (v.git === "bare" || v.main !== (scope === "メインのみ"))) return false;
  const text = normalize([s.name, s.project, ...Object.values(r.text ?? {}), stages[v.stage], results[v.verification],
    r.task && products[r.task.source], comparisonLabels[v.git], v.reason, ...v.activity.flatMap(a => [products[a.source], states[a.state]])].join(" "));
  return words.every(w => text.includes(w));
}

export function deviceName(devices: Map<string, string>, pc: string) {
  const name = devices.get(pc)!;
  return [...devices.values()].filter(n => n === name).length > 1 ? name + " · " + pc.slice(0, 8) : name;
}
