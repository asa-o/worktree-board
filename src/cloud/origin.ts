import { createHmac } from "node:crypto";
import { basename } from "node:path";
import type { Project } from "../board/model.ts";
import { alias } from "../cloud-contract/sync.ts";
import { read, type Git } from "../git/read.ts";

// URL パーサーの自動補正前に、対応している文字と構文だけを受け付ける。
export function github(value: string) {
  if (!/^[\x21-\x7e]+$/.test(value)) return;
  const path = /^(?:https:\/\/github\.com(?::443)?\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([^/]+)\/([^/]+)\/?$/i.exec(value);
  if (!path || /@/.test(value) && !/^(?:ssh:\/\/)?git@/.test(value)) return;
  const owner = path[1]!, repo = path[2]!.replace(/\.git$/i, "");
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) || /--|-$/.test(owner) ||
      !/^[a-z0-9_.-]{1,100}$/i.test(repo) || repo === "." || repo === ".." || /\.git$/i.test(repo)) return;
  return { repo, canonical: "github:v1:" + (owner + "/" + repo).toLowerCase() };
}

export async function origin(git: Git, project: Project, key: Buffer, number: number) {
  const mac = (s: string) => createHmac("sha256", key).update(s).digest("hex");
  const names = await read(git, project.path, "remote");
  const urls = names.split("\n").includes("origin") ? await Promise.all([false, true].map(async push =>
    (await read(git, project.path, "remote", "get-url", ...(push ? ["--push"] : []), "--all", "origin")).replace(/\n$/, ""))) : [];
  const [a, b] = urls.map(github);
  const same = a && a.canonical === b?.canonical ? a : undefined;
  const match = same ? mac(same.canonical) : null;
  const manual = project.name !== basename(project.path) ? alias.safeParse(project.name).data : undefined;
  const name = manual ?? alias.safeParse(same?.repo).data ?? "プロジェクト " + number;
  // 曖昧な接続先の変更検出用の値はこの PC の外へ出さない。
  return { name, match, stamp: match ?? mac("local:v1:" + JSON.stringify(urls)) };
}
