import type { CommitPage } from "../git/graph.ts";
import { graphCommit, pageLimit, permitted, type GraphCommit, type GraphPage, type Job } from "../cloud-contract/graph.ts";
import type { Permission } from "../cloud-contract/view.ts";

export function encodePage(input: CommitPage, grant: Permission, target: Pick<Job, "slotId" | "kind">, identify: (key: string) => string,
  limit = pageLimit - 1024): GraphPage | undefined {
  if (!permitted(grant, target)) return;
  const page: GraphPage = { commits: [], more: input.more, shallow: input.shallow, omitted: 0 };
  const alias = (raw: string) => identify("commit:" + raw);
  let bytes = 128;
  for (const c of input.commits) {
    const value: GraphCommit = { id: alias(c.id), parents: c.parents.map(alias), committedAt: c.committedAt };
    if (grant.options.includes("oid")) value.oid = c.id;
    for (const k of ["subject", "author"] as const) {
      if (!grant.options.includes(k) || !c[k]) continue;
      if (graphCommit.shape[k].safeParse(c[k]).success) value[k] = c[k];
      else page.omitted++;
    }
    if (grant.options.includes("refs") && target.kind === "projectGraph") {
      value.refs = c.refs.filter(ref => {
        if (graphCommit.shape.refs.safeParse([ref]).success) return true;
        page.omitted++;
        return false;
      });
    }
    bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > limit || page.commits.length >= 100 || !graphCommit.safeParse(value).success) {
      if (!page.commits.length) return;
      page.more = true;
      break;
    }
    page.commits.push(value);
  }
  return page;
}
