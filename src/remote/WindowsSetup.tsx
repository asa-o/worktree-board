import { useEffect, useState } from "react";
import { Download, Monitor } from "lucide-react";
import { downloadInfo, type setupLink } from "./installer.ts";

export function WindowsSetup({ close }: { close: () => void }) {
  const [open, change] = useState(false);
  const [info, show] = useState<ReturnType<typeof setupLink> | "unsupported" | "failed">();
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void downloadInfo(controller.signal).then(result => {
      if (!controller.signal.aborted) show(result ?? "unsupported");
    }).catch(() => { if (!controller.signal.aborted) show("failed"); });
    return () => controller.abort();
  }, [open]);
  if (!open) return <div className="setup-buttons">
    <button className="secondary" onClick={() => { show(undefined); change(true); }}><Monitor />この PC をセットアップ</button>
    <button className="link" onClick={close}>閲覧を続ける</button>
  </div>;
  return <section className="setup-info" aria-label="Windows 版の導入">
    <h3>Windows 版の導入</h3>
    <div aria-live="polite">
      {!info ? <p>配布対象と最新版を確認しています…</p> :
        info === "unsupported" ? <p>Windows 11 x64 を確認できません。対応する PC で Edge または Chrome を使ってください。</p> :
        info === "failed" ? <p>配布情報を確認できません。導入済みの場合は「接続方法に戻る」を選んでください。</p> : <>
          <p>Git を導入済みの Windows 11 x64 用です。ご自身のボードの URL と配布した版を確認してから開いてください。</p>
          <a className="primary" download href={info.path}><Download />Windows 版を取得（{info.version}）</a>
          <p>インストール後に開くサイトでこの PC を接続し、監視するフォルダーと共有範囲を選びます。取得だけでは共有は始まりません。</p>
        </>}
    </div>
    <div className="setup-buttons">
      <button className="secondary" onClick={() => change(false)}>接続方法に戻る</button>
      <button className="link" onClick={close}>閲覧を続ける</button>
    </div>
  </section>;
}
