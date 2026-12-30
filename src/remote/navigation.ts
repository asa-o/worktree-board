import { useEffect, useRef, useState } from "react";

const noticeId = () => /^#\/notifications\/([a-f0-9]{64})$/.exec(location.hash)?.[1] ?? "";
const initial = () => ({ tab: noticeId() ? "通知" : "作業", notice: noticeId(), selected: "", tree: false,
  graph: "", picks: {} as Record<string, string>, source: "" });
export type Route = ReturnType<typeof initial>;
type Point = { page: Route; y: number; focus: string; scroll?: Record<string, number> };

// ブラウザには使い捨ての番号だけを渡す。再読み込み・別ユーザーには引き継がない。
export function useNavigation(computer = false) {
  const [page, set] = useState(() => {
    const page = initial();
    if (computer && !page.notice) page.tab = "この PC";
    return page;
  });
  const stack = useRef<Point[]>([]), position = useRef(0);
  const token = useRef(crypto.randomUUID());
  function go(patch: Partial<Route>, replace = false) {
    const current = position.current;
    const next = { ...page, ...patch };
    if (!replace) {
      stack.current[current] = { page, y: scrollY, focus: document.activeElement?.id ?? "",
        scroll: Object.fromEntries([...document.querySelectorAll<HTMLElement>(".graph-scroll, .detail")].filter(e => e.id).map(e => [e.id, e.scrollTop])) };
      stack.current.length = ++position.current;
    }
    stack.current[position.current] = { page: next, y: 0, focus: "" };
    history[replace ? "replaceState" : "pushState"]({ id: token.current, n: position.current }, "",
      next.notice && next.tab === "通知" ? "/#/notifications/" + next.notice : "/");
    set(next);
    if (!replace) requestAnimationFrame(() => {
      if (matchMedia("(max-width: 800px)").matches || page.tab !== next.tab) window.scrollTo(0, 0);
      if (patch.selected) document.querySelector<HTMLElement>(".showing .detail button")?.focus({ preventScroll: true });
    });
  }
  // 明示的に「一覧へ戻る」ときだけ、ツリーや親コミットの中間地点を飛ばす。
  // ブラウザの戻る・進むは従来どおり一操作ずつ復元する。
  function closeWork() {
    for (let i = position.current - 1; i >= 0; i--) {
      const origin = stack.current[i]?.page;
      if (origin && ((origin.tab === "作業" && !origin.selected) ||
        (origin.tab === "通知" && origin.notice && stack.current[i + 1]?.page.tab === "作業"))) {
        history.go(i - position.current);
        return;
      }
    }
    go({ selected: "", tree: false }, true);
  }
  function openNotice(id: string) {
    const previous = stack.current[position.current - 1]?.page;
    if (!id && page.tab === "通知" && page.notice && previous?.tab === "通知" && !previous.notice) history.back();
    else go({ tab: "通知", notice: id });
  }
  useEffect(() => {
    history.scrollRestoration = "manual";
    go({}, true);
    function pop(event: PopStateEvent) {
      const index = event.state?.n;
      const point = event.state?.id === token.current ? stack.current[index] : undefined;
      if (!point) {
        // 外部の通知リンクや Service Worker から移動した履歴にも復元用の番号を割り当てる。
        const page = initial();
        position.current = 0;
        token.current = crypto.randomUUID();
        stack.current = [{ page, y: 0, focus: "" }];
        history.replaceState({ id: token.current, n: 0 }, "");
        set(page);
        return;
      }
      position.current = index;
      set(point.page);
      requestAnimationFrame(() => {
        for (const [key, value] of Object.entries(point.scroll ?? {})) document.getElementById(key)?.scrollTo(0, value);
        window.scrollTo(0, point.y);
        document.getElementById(point.focus)?.focus({ preventScroll: true });
      });
    }
    window.addEventListener("popstate", pop);
    return () => { window.removeEventListener("popstate", pop); history.scrollRestoration = "auto"; };
  }, []);
  return { page, go, closeWork, openNotice };
}
export type Navigation = ReturnType<typeof useNavigation>;
