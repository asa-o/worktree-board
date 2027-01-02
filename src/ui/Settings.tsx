import { Storage } from "./Storage.tsx";
import { ProjectSettings, type ProjectActions } from "./Projects.tsx";
export { Modal } from "./Projects.tsx";
import type { Project, Retention } from "../board/model.ts";
import { api, type Save } from "./api.ts";
import { Sharing } from "./Sharing.tsx";

interface Options {
  inactivityDays: number;
  projects: Project[]; busy: boolean; close: () => void; save: Save; retention: Retention; erased: () => void;
}

export function projectActions(save: Save): ProjectActions {
  return {
    pick: signal => api("folder", {}, "POST", signal),
    add: input => save("repositories", input),
    edit: (project, patch) => save("repositories/" + project.id, patch, "PATCH"),
    override: (row, target) => save("repositories/" + row.projectId, { worktreeId: row.id, target }, "PATCH"),
    recheck: row => api("worktrees/" + row.id + "/recheck", {}),
  };
}

export function Settings(options: Options & { current: string; register: () => void; sharing?: boolean }) {
  const actions = projectActions(options.save);
  return <ProjectSettings {...options} save={actions.edit} pick={actions.pick} initialTab={options.sharing ? "共有" : "登録済み"}
    tabs={{ 保存データ: <Storage {...options} actions={{
      threshold: days => options.save("inactivity", { days }),
      retain: input => options.save("retention", input),
      preview: (id, signal) => api("repositories/" + id + "/erasure", undefined, "GET", signal),
      erase: (id, confirmation) => options.save("repositories/" + id + "/erasure", { confirmation }),
    }} />, 共有: <Sharing projects={options.projects.filter(p => p.monitoring)} /> }} />;
}
