import { WindowsSetup } from "./WindowsSetup.tsx";
import { authenticate, checkPermission, desktopLink } from "./browser.ts";
import { onEnd, stored } from "./permit.ts";
import { portNumber, protocol, type Failure } from "../cloud-contract/browser.ts";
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
type Link = (NonNullable<ReturnType<typeof parse>> & { desktop?: never }) | ReturnType<typeof desktopLink>;
function setupPort() {
  const value = /^#setup=([1-9]\d{0,4})$/.exec(location.hash);
  if (value) return portNumber.safeParse(Number(value[1])).data;
}
let setup = setupPort();

// 起動情報は HTTP の要求に載せず、アドレス欄からも取り除く。通知リンクには干渉しない。
let invitation = parse(location.hash);
if (invitation || setup) history.replaceState(null, "", location.pathname);
// 開いているボードのアドレス欄に、再起動後の URL を入力した場合も新しい接続を使う。
window.addEventListener("hashchange", () => {
  if (parse(location.hash) || setupPort()) location.reload();
});
export function forgetComputer() {
  invitation = undefined;
  setup = undefined;
  try { sessionStorage.removeItem(storage); } catch { /* 保存不可 */ }
}

export function useComputer(uid: string, allowed: boolean, clearLive: (value: undefined) => void) {
  const [link, change] = useState<Link | undefined>(() => {
    if (setup) return;
    if (invitation) return invitation;
    try { return parse(sessionStorage.getItem(storage) ?? ""); } catch { return; }
  });
  const [port] = useState(setup);
  const [offer, setOffer] = useState(!!setup);
  const [unavailable, warn] = useState(false);
  const chosen = useRef(!!port || !!link);
  function set(value?: Link) {
    chosen.current = true;
    clearLive(undefined);
    change(value);
  }
  useEffect(() => onEnd(account => {
    if (account === uid) { forgetComputer(); setOffer(false); set(); }
  }), [uid]);
  useEffect(() => {
    if (!allowed || chosen.current) return;
    let active = true;
    void stored(uid).then(saved => {
      if (active && !chosen.current && saved) set(desktopLink({ uid, port: saved.port, once: false, saved }));
    }).catch(() => { if (active) warn(true); });
    return () => { active = false; };
  }, [uid, allowed]);
  return { link, set, uid, allowed, port, unavailable, offer: allowed && offer,
    dismiss() { setup = undefined; setOffer(false); } };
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
  function pair(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const port = portNumber.safeParse(Number(form.get("port")));
    if (!port.success || !pc.allowed) return;
    forgetComputer();
    pc.set(desktopLink({ uid: pc.uid, port: port.data, once: form.has("once") }));
    connected();
  }
  return <dialog className="settings pc-connect" ref={ref} onCancel={close} aria-label="この PC を接続">
    <header><h2>この PC を接続</h2><button className="icon" aria-label="閉じる" onClick={close}><X /></button></header>
    {pc.allowed && !pc.port && <WindowsSetup close={close} />}
    {pc.allowed && <form onSubmit={pair}>
      <h3>Windows 常駐版</h3>
      <p>通知領域で「ブラウザを追加」を選んでから5分以内に接続します。ブラウザと PC の確認番号が同じときだけ許可してください。</p>
      <label>ポート番号<input name="port" type="number" required min="1" max="65535" defaultValue={pc.link?.desktop?.port ?? pc.port ?? 47831} /></label>
      <label><input type="checkbox" name="once" defaultChecked={pc.unavailable} />今回だけ接続する</label>
      <p>{pc.unavailable ? "保存した許可を読み込めません。今回だけ接続できます。" :
        "許可すると次回からこのアカウントで自動接続します。共有設定は変わりません。"}</p>
      <button className="primary">起動済みの PC を接続</button>
    </form>}
    <form onSubmit={submit}>
      {pc.allowed && <h3>手動起動版</h3>}
      <p>この PC の Git、作業履歴、メモを使い、データ共有をオン・オフできます。接続しても共有設定は変わりません。</p>
      <p>開発 PC で <code>npm run board</code> を実行し、表示された URL を同じ PC で開くか、ここに貼り付けてください。</p>
      <label>起動 URL<input type="password" name="url" autoComplete="off" required /></label>
      {failed && <p role="alert">このサイト用の起動 URL を確認してください。</p>}
      <button className="primary">接続する</button>
    </form>
  </dialog>;
}

const messages: Record<Failure, string> = {
  closed: "通知領域の「ブラウザを追加」を選び、5分以内にもう一度接続してください。",
  busy: "承認待ち、接続上限、または試行回数の上限です。不要な許可を取り消すか、少し待ってください。",
  denied: "許可されていません。サイトの権限と、この端末へのアクセス許可を確認してください。",
  expired: "接続の有効期限が切れました。再接続してください。",
  revoked: "このブラウザの許可を確認できません。通知領域からブラウザを追加してください。",
  storage: "許可を保存できません。「今回だけ接続する」を選んで再度承認してください。",
  invalid: "接続先を確認できません。ポート番号と接続先を確認してください。",
  version: "通信版が一致しません。Windows 版を確認するか、手動起動版の起動 URL を使ってください。",
  offline: "応答を確認できません。常駐版の起動とブラウザのアクセス許可、通信環境を確認してください。",
};

export function ComputerFrame({ link, nav, leave, disconnect, retry, enterUrl, live }: {
  live: (value: LiveView | undefined) => void;
  link: Link; nav: Navigation; leave: () => void; disconnect: () => void; retry: () => void; enterUrl: () => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<"waiting" | "slow" | "expired" | "ready">("waiting");
  const initial = useRef(true);
  const [load, allow] = useState(!link.desktop);
  const [code, show] = useState("");
  const [reason, fail] = useState<Failure>();
  useLayoutEffect(() => {
    const desktop = link.desktop;
    if (!desktop) return;
    const controller = new AbortController();
    let close: (() => void) | undefined;
    function stop(reason: Failure) {
      close?.();
      controller.abort();
      live(undefined);
      fail(reason);
      setState("expired");
    }
    function begin(event: MessageEvent) {
      if (!frame.current?.contentWindow || event.source !== frame.current.contentWindow || event.origin !== link.origin ||
          event.data?.board !== "browser" || !desktop || close) return;
      if (event.data.version !== protocol || event.ports.length !== 1) return stop("version");
      close = authenticate(desktop, event.ports[0]!, show, value => {
        if (!desktop.once) desktop.saved = value;
        show("");
        setState("ready");
      }, stop);
    }
    window.addEventListener("message", begin, { signal: controller.signal });
    void checkPermission(controller.signal, () => stop("denied")).then(ok => {
      if (ok && !controller.signal.aborted) allow(true);
    });
    return () => { controller.abort(); close?.(); };
  }, [link]);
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
      if (!frame.current?.contentWindow || event.origin !== link.origin || event.source !== frame.current.contentWindow) return;
      if (ready && link.desktop?.saved && event.data?.board === "restarted") {
        live(undefined);
        retry();
        return;
      }
      if (!link.desktop && event.data?.board === "ready") {
        invitation = undefined;
        try { sessionStorage.setItem(storage, link.fragment); } catch { /* 再読み込み時は起動 URL を使う */ }
        setState("ready");
      }
      if (!link.desktop && !ready && event.data?.board === "expired") {
        forgetComputer();
        setState("expired");
      }
      if (ready && event.data?.board === "live") {
        const result = liveView.safeParse(event.data.value);
        live(result.data);
        if (!link.desktop && initial.current && result.success && visible) nav.go({ tab: "作業", notice: "" }, true);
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
        case "disconnect": disconnect(); break;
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
    {load && state !== "expired" && <iframe className="computer-frame" ref={frame} title="この PC のボード" hidden={!ready || !visible}
      referrerPolicy="no-referrer" allow="clipboard-write; loopback-network; local-network-access" src={link.src}
      sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" />}
    {!ready && visible && <main className="empty">
      {link.desktop ? <>
        <h2>{reason ? "この PC に接続できません" : code ? "確認番号を照合してください" : "この PC に接続中…"}</h2>
        {code && !reason && <><strong className="pc-code">{code}</strong>
          <p>Windows の確認画面と同じ番号のときだけ、30秒以内に許可してください。</p></>}
        {(reason || (state === "slow" && !code)) && <>
          <p role="alert">{messages[reason ?? "offline"]}</p>
          <button className="primary" onClick={retry}>再接続</button>
          <button className="secondary" onClick={enterUrl}>接続方法を選ぶ</button>
        </>}
      </> : <>
      <h2>{state === "expired" ? "この起動 URL は使えません" : "この PC に接続中…"}</h2>
      {state === "expired" && <p role="alert">この PC で <code>npm run board</code> を実行したときに表示された、最新の URL を入力してください。</p>}
      {state === "slow" && <>
        <p role="alert">この PC から応答がありません。ブラウザでこの端末へのアクセスを許可してください。許可済みの場合は、ボードが起動中か確認し、最新の起動 URL を使ってください。</p>
        <button className="primary" onClick={retry}>再接続</button>
      </>}
      {state !== "waiting" && <button className={state === "expired" ? "primary" : "secondary"} onClick={enterUrl}>起動 URL を入力</button>}
      </>}
      <button className="secondary" onClick={disconnect}>全 PC の共有データを見る</button>
      <button className="secondary" onClick={leave}>ログアウト</button>
    </main>}
  </>;
}
