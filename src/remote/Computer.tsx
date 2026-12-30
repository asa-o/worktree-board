import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { invitation as enrollment } from "../cloud-contract/connect.ts";
import { liveView, type LiveView } from "../cloud-contract/live.ts";
import { id } from "../cloud-contract/sync.ts";
import { personalInfo } from "../cloud-contract/personal.ts";
import { fetchOwner, recent } from "./client.ts";
import { X } from "lucide-react";
import type { Navigation } from "./navigation.ts";

const storage = "board.pc";
let manager: Window | null;
export function openManager() {
  // 起動情報を別タブの sessionStorage に複製しない。
  let saved: string | null = null;
  try { saved = sessionStorage.getItem(storage); sessionStorage.removeItem(storage); } catch { /* 保存不可 */ }
  manager = window.open("/manage.html", "_blank");
  if (saved) try { sessionStorage.setItem(storage, saved); } catch { /* 保存不可 */ }
}
async function approve(value: unknown) {
  const ticket = enrollment.parse(value);
  const info = personalInfo.parse(await fetchOwner("personal"));
  if (!info.personal) {
    if (!info.owner || info.legacy.length) throw new Error("共有管理で旧閲覧者の許可を確認し、個人用に移行してください。");
    if (!confirm("このボードを個人用に移行し、確認した範囲で自動共有を開始しますか？")) throw new Error("移行を中止しました。");
  }
  if (info.extra.length && !confirm("標準に加えて " + info.extra.map(k => k === "text" ? "次の作業と検証詳細" :
    "既存の Git 履歴・件名・作者・参照・コミット ID").join("、") + " も共有しますか？")) throw new Error("移行を中止しました。");
  await recent();
  if (!info.personal) await fetchOwner("personal/migrate", { remove: [] });
  const result = await fetchOwner("personal/approve", ticket) as { ticket: string };
  if (result.ticket !== ticket.ticket) throw new Error();
}
function parse(fragment: string) {
  const found = /^#pc=([1-9]\d{0,4})\.([\w-]{43})(&motion=on)?$/.exec(fragment);
  if (!found || Number(found[1]) > 65535) return;
  const origin = "http://127.0.0.1:" + found[1];
  return { origin, src: origin + "/pc#" + found[2] + (found[3] ?? ""), fragment };
}
type Link = NonNullable<ReturnType<typeof parse>>;

// 起動情報は HTTP の要求に載せず、アドレス欄からも取り除く。通知リンクには干渉しない。
let invitation = parse(location.hash);
if (invitation) history.replaceState(null, "", location.pathname);
// 開いているボードのアドレス欄に、再起動後の URL を入力した場合も新しい接続を使う。
window.addEventListener("hashchange", () => {
  if (parse(location.hash)) location.reload();
});
export function forgetComputer() {
  invitation = undefined;
  try { sessionStorage.removeItem(storage); } catch { /* 保存不可 */ }
}

export function useComputer() {
  const [link, set] = useState(() => {
    if (invitation) return invitation;
    try { return parse(sessionStorage.getItem(storage) ?? ""); } catch { return; }
  });
  return { link, set };
}
type Computer = ReturnType<typeof useComputer>;

export function Connect({ pc, close, connected }: { pc: Computer; close: () => void; connected: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [failed, fail] = useState(false);
  useEffect(() => { ref.current?.showModal(); }, []);
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    try {
      const url = new URL(String(new FormData(e.currentTarget).get("url")));
      const link = parse(url.hash);
      if (url.origin === location.origin && url.pathname === "/" && !url.search && link) {
        pc.set(link);
        connected();
        return;
      }
    } catch { /* 案内は共通 */ }
    fail(true);
  }
  return <dialog className="settings" ref={ref} onCancel={close} aria-label="この PC を接続">
    <header><h2>この PC を接続</h2><button className="icon" aria-label="閉じる" onClick={close}><X /></button></header>
    <form onSubmit={submit}>
      <p>この PC の Git、作業履歴、メモを使い、データ共有をオン・オフできます。接続しても共有設定は変わりません。</p>
      <p>開発 PC で <code>npm run board</code> を実行し、表示された URL を同じ PC で開くか、ここに貼り付けてください。</p>
      <label>起動 URL<input type="password" name="url" autoComplete="off" required /></label>
      {failed && <p role="alert">このサイト用の起動 URL を確認してください。</p>}
      <button className="primary">接続する</button>
    </form>
  </dialog>;
}

export function ComputerFrame({ link, nav, leave, disconnect, retry, enterUrl, live }: {
  live: (value: LiveView | undefined) => void;
  link: Link; nav: Navigation; leave: () => void; disconnect: () => void; retry: () => void; enterUrl: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<"waiting" | "slow" | "expired" | "ready">("waiting");
  const initial = useRef(true);
  const ready = state === "ready";
  const visible = nav.page.tab === "この PC";
  useEffect(() => {
    if (state !== "waiting") return;
    const timer = setTimeout(() => setState(current => current === "waiting" ? "slow" : current), 7000);
    return () => clearTimeout(timer);
  }, [state]);
  useLayoutEffect(() => {
    function receive(event: MessageEvent) {
      if (ready && manager && event.source === manager && event.origin === location.origin &&
          event.data?.board === "prove" && id.safeParse(event.data.ticket).success) {
        frame.current?.contentWindow?.postMessage({ board: "prove", ticket: event.data.ticket }, link.origin);
        return;
      }
      if (event.origin !== link.origin || event.source !== frame.current?.contentWindow) return;
      if (event.data?.board === "ready") {
        invitation = undefined;
        try { sessionStorage.setItem(storage, link.fragment); } catch { /* 再読み込み時は起動 URL を使う */ }
        setState("ready");
      }
      if (!ready && event.data?.board === "expired") {
        forgetComputer();
        setState("expired");
      }
      if (ready && event.data?.board === "live") {
        const result = liveView.safeParse(event.data.value);
        live(result.data);
        if (initial.current && result.success && visible) nav.go({ tab: "作業", notice: "" }, true);
        initial.current = false;
      }
      if (ready && event.data?.board === "proved" && id.safeParse(event.data.ticket).success) {
        manager?.postMessage({ board: "proved", ticket: event.data.ticket, ok: event.data.ok === true }, location.origin);
      }
      if (!visible || !ready) return;
      switch (event.data?.board) {
        case "all": nav.go({ tab: "作業", notice: "" }); break;
        case "notices": nav.openNotice(""); break;
        case "logout": leave(); break;
        case "manage": openManager(); break;
        case "approve": {
          const request = enrollment.safeParse(event.data.request);
          if (!request.success) break;
          const source = frame.current!.contentWindow!;
          const finish = (error?: string) => {
            if (source === frame.current?.contentWindow) source.postMessage({
              board: "approval", ticket: request.data.ticket, error,
            }, link.origin);
          };
          void approve(request.data).then(() => finish(), e => finish(e instanceof Error && /^(共有管理で|移行を中止)/.test(e.message) ?
            e.message : "接続を承認できません。本人確認とネットワークを確認してください。"));
          break;
        }
      }
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [nav, link, ready, visible, leave]);
  return <>
    {state !== "expired" && <iframe className="computer-frame" ref={frame} title="この PC のボード" hidden={!ready || !visible}
      referrerPolicy="no-referrer" allow="clipboard-write; loopback-network; local-network-access" src={link.src}
      sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" />}
    {!ready && visible && <main className="empty">
      <h2>{state === "expired" ? "この起動 URL は使えません" : "この PC に接続中…"}</h2>
      {state === "expired" && <p role="alert">この PC で <code>npm run board</code> を実行したときに表示された、最新の URL を入力してください。</p>}
      {state === "slow" && <>
        <p role="alert">この PC から応答がありません。ブラウザでこの端末へのアクセスを許可してください。許可済みの場合は、ボードが起動中か確認し、最新の起動 URL を使ってください。</p>
        <button className="primary" onClick={retry}>再接続</button>
      </>}
      {state !== "waiting" && <button className={state === "expired" ? "primary" : "secondary"} onClick={enterUrl}>起動 URL を入力</button>}
      <button className="secondary" onClick={disconnect}>全 PC の共有データを見る</button>
      <button className="secondary" onClick={leave}>ログアウト</button>
    </main>}
  </>;
}
