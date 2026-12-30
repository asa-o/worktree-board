import { start } from "./start.ts";

if (start("共有管理 · Worktree Board")) await import("./manage.tsx");
