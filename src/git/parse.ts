import { isAbsolute, normalize } from "node:path";
import { InspectionError, oid, type Changes, type Registration } from "./model.ts";

function invalid(): never {
  throw new InspectionError("invalid_output");
}

export function parseList(text: string): Registration[] {
  if (!text.endsWith("\0\0")) invalid();
  return text.slice(0, -2).split("\0\0").map((block, i) => {
    const [first, ...lines] = block.split("\0");
    if (!first?.startsWith("worktree ") || !isAbsolute(first.slice(9))) invalid();
    const fields = new Map<string, string>();
    for (const line of lines) {
      const pos = line.indexOf(" ");
      const key = pos < 0 ? line : line.slice(0, pos);
      if (!key || fields.has(key)) invalid();
      fields.set(key, pos < 0 ? "" : line.slice(pos + 1));
    }
    const bare = fields.has("bare");
    const raw = fields.get("HEAD");
    const ref = fields.get("branch");
    const detached = fields.has("detached");
    if (!bare && (!raw || (!ref && !detached) || (ref && detached))) invalid();
    if (ref && !ref.startsWith("refs/heads/")) invalid();
    return {
      path: normalize(first.slice(9)), main: i === 0, bare, detached,
      locked: fields.has("locked"), prunable: fields.has("prunable"),
      head: !raw || /^(0{40}|0{64})$/.test(raw) ? null : oid.parse(raw),
      branch: ref?.slice(11) ?? null,
    };
  });
}

export function parseStatus(text: string) {
  const counts: Changes = { tracked: 0, staged: 0, unstaged: 0, conflicts: 0, untracked: 0, renamed: 0 };
  if (!text.endsWith("\0")) invalid();
  const records = text.slice(0, -1).split("\0");
  let head: string | null | undefined;
  let branch: string | null | undefined;
  for (let i = 0; i < records.length; i++) {
    const line = records[i]!;
    if (line.startsWith("# branch.oid ")) {
      const value = line.slice(13);
      head = value === "(initial)" ? null : oid.parse(value);
    } else if (line.startsWith("# branch.head ")) {
      const value = line.slice(14);
      branch = value === "(detached)" ? null : value;
    } else if (line.startsWith("# ") || line.startsWith("! ")) {
      continue;
    } else if (line.startsWith("? ")) {
      counts.untracked++;
    } else if (line.startsWith("u ")) {
      counts.conflicts++;
      counts.tracked++;
    } else if (/^[12] [A-Z.]{2} /.test(line)) {
      counts.tracked++;
      if (line[2] !== ".") counts.staged++;
      if (line[3] !== ".") counts.unstaged++;
      if (line[0] === "2") {
        if (line.slice(2, 4).includes("R")) counts.renamed++;
        if (!records[++i]) invalid(); // NUL の次は旧パスであり、別の変更ではない。
      }
    } else invalid();
  }
  if (head === undefined || branch === undefined) invalid();
  return { head, branch, counts };
}

export function parseRefs(text: string, upstreams?: Map<string, string>) {
  const refs = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (!line) continue;
    const [hash, ref, upstream] = line.split(" ");
    if (!ref) invalid();
    refs.set(ref, oid.parse(hash));
    if (upstream && ref.startsWith("refs/heads/")) upstreams?.set(ref.slice(11), upstream);
  }
  return refs;
}
