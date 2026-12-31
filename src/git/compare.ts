import { InspectionError, oid, type Integration, type Repository } from "./model.ts";
import { read, type Git } from "./read.ts";

export async function distanceTo(git: Git, cwd: string, head: string, target: string) {
  if (head === target) return { ahead: 0, behind: 0 };
  const counts = await read(git, cwd, "rev-list", "--left-right", "--count", target + "..." + head);
  const match = /^(\d+)\s+(\d+)$/.exec(counts.trim());
  if (!match) throw new InspectionError("invalid_output");
  return { ahead: Number(match[2]), behind: Number(match[1]) };
}

export function comparator(git: Git, cwd: string, shallow: boolean, mappings: Repository["mappings"]) {
  const chains = new Map<string, Promise<string[]>>();
  const ancestor = async (head: string, target: string) =>
    head === target || (await git(cwd, ["merge-base", "--is-ancestor", head, target], true)) !== null;

  // 第一親では「この先端を含む」が一度成立すると以後も成立する。日時では探さない。
  async function firstIncluded(head: string, target: string) {
    if (!chains.has(target)) {
      chains.set(target, read(git, cwd, "rev-list", "--first-parent", "--reverse", target)
        .then(text => text.trim().split("\n").map(value => oid.parse(value))));
    }
    const chain = await chains.get(target)!;
    if (chain.at(-1) !== target) throw new InspectionError("invalid_output");
    let left = 0;
    let right = chain.length - 1;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      if (await ancestor(head, chain[middle]!)) right = middle;
      else left = middle + 1;
    }
    return chain[left]!;
  }

  return async (head: string, target: string): Promise<Integration> => {
    if ((await read(git, cwd, "cat-file", "-t", head)).trim() !== "commit") throw new InspectionError("git");
    if (head === target) {
      return { state: "same", reason: "same", ahead: 0, behind: 0, firstIncluded: head };
    }

    const included = await ancestor(head, target);
    if (!included) {
      const mapping = mappings.find(item => item.old === head);
      if (mapping && await ancestor(mapping.mapped, target)) {
        return { state: "mapped", reason: "mapping", mapped: mapping.mapped };
      }
      if (shallow) return { state: "pending", reason: "shallow" };
      if (await git(cwd, ["merge-base", head, target], true) === null) {
        return { state: "pending", reason: "unrelated" };
      }
    }

    const distance = await distanceTo(git, cwd, head, target);
    if (included) {
      return { state: "included", reason: "ancestor", ...distance, firstIncluded: await firstIncluded(head, target) };
    }

    const trees = (await read(git, cwd, "rev-parse", head + "^{tree}", target + "^{tree}")).trim().split("\n");
    if (oid.parse(trees[0]) === oid.parse(trees[1])) return { state: "candidate", reason: "tree", ...distance };
    if ((await read(git, cwd, "rev-list", "-1", "--merges", target + ".." + head)).trim()) {
      return { state: "outside", reason: "merge", ...distance };
    }
    const patches = (await read(git, cwd, "cherry", target, head)).split("\n").filter(Boolean);
    if (patches.some(line => !/^[+-] [0-9a-f]+$/.test(line))) throw new InspectionError("invalid_output");
    const matchedPatches = patches.filter(line => line.startsWith("- ")).length;
    if (matchedPatches > 0 && matchedPatches === patches.length && matchedPatches === distance.ahead) {
      return { state: "candidate", reason: "patches", ...distance, matchedPatches };
    }
    return { state: "outside", reason: matchedPatches ? "partial" : "different", ...distance, matchedPatches };
  };
}
