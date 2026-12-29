import type { Commit } from "../git/graph.ts";

export const rowHeight = 26;
const step = 12;
const colors = ["#0078db", "#e16d03", "#9844d2", "#db3036", "#008d8b", "#c58a02", "#347e3b", "#dd4190"];

interface Lane {
  column: number;
  color: string;
  start: number;
}

// 子から親の順にたどる。第1親には同じ列と色を引き継ぎ、合流は親の位置まで待つ。
// 長い縦線は途中の行ごとに分割せず、親が現れた時点でまとめて描く。
export function layoutGraph(commits: Pick<Commit, "id" | "parents">[]) {
  const waiting = new Map<string, Lane[]>();
  const columns: (string | undefined)[] = [];
  const paths: { d: string; color: string }[] = [];
  const nodes: { x: number; y: number; color: string; indent: number }[] = [];
  const x = (column: number) => 14 + column * step;
  let next = 0;
  let width = 0;

  function allocate(except = -1) {
    const free = columns.findIndex((value, i) => !value && i !== except);
    const column = free >= 0 ? free : columns.length;
    // 同時に見えている線とできるだけ異なる色にする。
    let color = colors[next++ % colors.length]!;
    for (let i = 1; i < colors.length && columns.includes(color); i++) color = colors[next++ % colors.length]!;
    columns[column] = color;
    return { column, color };
  }

  function vertical(lane: Lane, end: number) {
    if (end > lane.start) paths.push({ color: lane.color, d: "M" + x(lane.column) + " " + lane.start + "V" + end });
  }

  for (const [index, commit] of commits.entries()) {
    const y = index * rowHeight + rowHeight / 2;
    const incoming = waiting.get(commit.id) ?? [];
    const { column, color } = incoming[0] ?? allocate();
    for (const lane of incoming) {
      columns[lane.column] = undefined;
      if (lane.column === column) {
        vertical(lane, y);
      } else {
        const from = x(lane.column), to = x(column);
        const end = y - rowHeight / 2;
        vertical(lane, end);
        paths.push({ color: lane.color, d: `M${from} ${end} C${from} ${y - 3} ${from} ${y} ${to} ${y}` });
      }
    }
    waiting.delete(commit.id);
    columns[column] = undefined;
    for (const [i, id] of commit.parents.entries()) {
      const lanes = waiting.get(id) ?? [];
      const shared = i > 0 && lanes[0];
      const parent = shared || (i === 0 ? { column, color } : allocate(column));
      const from = x(column), to = x(parent.column);
      const end = y + rowHeight / 2;
      if (from !== to) {
        const d = `M${from} ${y} C${to} ${y} ${to} ${y + 3} ${to} ${end}`;
        paths.push({ color: parent.color, d });
      }
      if (!shared) {
        columns[parent.column] = parent.color;
        lanes.push({ ...parent, start: from === to ? y : end });
        // 複数の子の第1親が同じなら左側の線を残す。
        waiting.set(id, lanes.sort((a, b) => a.column - b.column));
      }
    }
    const indent = x(columns.length - 1) + 16;
    width = Math.max(width, indent);
    nodes.push({ x: x(column), y, color, indent });
    while (columns.length && !columns.at(-1)) columns.pop();
  }
  const height = commits.length * rowHeight;
  for (const lanes of waiting.values()) for (const lane of lanes) vertical(lane, height);
  return { paths, nodes, height, width };
}
