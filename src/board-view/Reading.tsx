import { isWaiting, type Session } from "../board/model.ts";
import { states } from "./labels.ts";
import { CheckCircle2, CircleAlert, LoaderCircle, CircleDashed, GitBranch, House } from "lucide-react";
import type { Reading } from "./model.ts";
import { labels } from "../git/labels.ts";

export const gitLabels = { ...labels, reference: "基準ブランチ", bare: "bare 管理元" };
export function MainBadge() {
  return <span className="main-badge"><House aria-hidden="true" />メイン</span>;
}
export function GitResult({ status, ahead }: { status: Reading["git"]; ahead?: number | undefined }) {
  const Icon = ["same", "included", "mapped"].includes(status) ? CheckCircle2 :
    status === "outside" || status === "reference" ? GitBranch : CircleDashed;
  return <span className={"result " + status}><Icon />{gitLabels[status]}
    {status === "outside" && ahead !== undefined && " " + ahead + "件"}</span>;
}
export function Priority({ value: v }: { value: Reading }) {
  return v.reason ? <small className="warning"><b className={"priority rank" + v.priority}>優先{v.priority}</b>
    <span>{v.reason}</span></small> : null;
}
export function Changes({ value: c }: { value: Reading["changes"] }) {
  return c ? <dl className="breakdown">
    <dt>追跡中</dt><dd>{c.tracked}件（ステージ済み {c.staged} ・ 未ステージ {c.unstaged}）</dd>
    <dt>未追跡</dt><dd>{c.untracked}項目</dd>
    <dt>内訳</dt><dd>競合 {c.conflicts}件 ・ 改名 {c.renamed}件</dd>
  </dl> : null;
}

export function Waiting({ label }: { label: string }) {
  return <span className="signal waiting"><CircleAlert aria-hidden="true" />{label}</span>;
}

export function SessionState({ state, archived = false }: { state: Session["state"]; archived?: boolean }) {
  const label = states[state];
  return <span className={"state " + state}>
    {!archived && state === "running" ? <span className="signal working"><LoaderCircle aria-hidden="true" />{label}</span> :
      !archived && (state === "permission" || isWaiting(state)) ? <Waiting label={label} /> : label}
  </span>;
}
