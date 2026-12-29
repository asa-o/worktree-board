import { join } from "node:path";
import { boardService } from "../board/service.ts";
import { settings } from "../board/settings.ts";
import { openBoard } from "../git/database.ts";
import { reader } from "../git/read.ts";
import { probe } from "./clients.ts";
import { endpoint, type Step } from "./endpoint.ts";
import { createLab } from "./lab.ts";

// 同じ試験リポジトリのメインと追加ツリーで、両製品の依頼が重なったことを確認してから報告に進む。
async function check() {
  const lab = createLab();
  const file = join(lab.data, "並行 試験.sqlite");
  const root = file + ".hooks";
  try {
    using db = openBoard(file);
    const service = boardService(db, settings(), reader(10000, lab.env), { root });
    try {
      await service.configure(null, { path: lab.main, target: "main" });
      service.watch();
      const barrier = Promise.withResolvers<void>();
      const timeout = setTimeout(barrier.resolve, 25000);
      let started = 0;
      let concurrent = false;
      const products = ["claude", "codex"] as const;
      const results = await Promise.allSettled(products.map(async product => {
        const claude = product === "claude";
        const place = service.list(false).rows.find(r => r.snapshot.main === claude)!;
        const local = { ...lab, env: { ...lab.env }, cwd: claude ? lab.main : lab.cwd };
        let turnRef: string | undefined;
        let accepted = false;
        const step: Step = async (round, input, last) => {
          const call = (name: string, args: Record<string, unknown>) => claude ?
            { name: "mcp__board__" + name, input: args } : { namespace: "mcp__board", name, input: args };
          if (round === 1) {
            turnRef = /turnRef=(turn_[a-f0-9]{64})/.exec(input)?.[1];
            if (++started === 2) {
              service.tick();
              concurrent = service.list(false).rows.every(row => row.sessions.some(s => s.state === "running"));
              barrier.resolve();
            }
            await barrier.promise;
            return call("board_context", { turnRef });
          }
          if (round === 2 && turnRef && last.includes(place.id) && last.includes(lab.head)) {
            return call("board_report", { turnRef, requestId: "req_" + product, worktreeId: place.id, head: lab.head,
              expectedRevision: 0, create: true, stage: "testing", title: claude ? "検索の確認" : "履歴の確認",
              next: "結果を確認", verification: { status: "not_run" } });
          }
          accepted = round === 3 && last.includes("accepted");
        };
        const api = await endpoint(product, local, "normal", step);
        try {
          const client = await probe(product, local, api, "normal", root, file);
          service.tick();
          await service.idle();
          const { row, reports } = service.detail(place.id);
          const ok = !!(client.removed && client.replied && client.code === 0 && accepted && reports.length === 1 &&
            reports[0]!.source === product && reports[0]!.session && row.sessions.length === 1 &&
            row.sessions[0]!.source === product && row.progress?.task?.revision === 1);
          console.log(JSON.stringify({ product, ...client, concurrent, accepted, ok }));
          return ok;
        } finally { api.close(); }
      }));
      clearTimeout(timeout);
      if (!concurrent || results.some(r => r.status === "rejected" || !r.value)) throw new Error();
    } finally { await service.close(); }
  } finally { lab.close(); }
}

check().catch(() => {
  console.error("両製品の同時受信、報告、解除の確認に失敗しました。");
  process.exitCode = 1;
});
