import { desktopPlan } from "../activity/desktop.ts";
import { lockWriter } from "../git/database.ts";
import { permissionStore } from "./permissions.ts";

// 署名済み配布物が対象にしていた DB とサイトだけ。表示用の履歴・共有状態には触れない。
export function removeConnections(local: string, site: string, db: string, bridge: string,
  homes: Parameters<typeof desktopPlan>[0]) {
  using writer = lockWriter(db);
  const browsers = permissionStore(db, site, local);
  if (browsers.permits.length) browsers.save(browsers.port, []);
  let removed = 0;
  for (const product of ["codex", "claude"] as const) {
    for (const kind of ["hooks", "mcp"] as const) {
      let plan: ReturnType<typeof desktopPlan>;
      try { plan = desktopPlan(homes, product, kind, true, db, bridge); }
      catch { continue; } // 製品未導入、控えが特定できない定義、別の設定元は変更しない。
      if (plan.apply) {
        plan.apply();
        removed++;
      }
    }
  }
  return removed;
}
