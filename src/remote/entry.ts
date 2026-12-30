import { start } from "./start.ts";

if (start("Worktree Board")) {
  const theme = document.createElement("meta");
  theme.name = "theme-color";
  theme.content = "#104c47";
  document.head.append(theme);
  for (const [rel, href] of [["manifest", "/manifest.webmanifest"], ["icon", "/board.svg"]] as const) {
    const link = document.createElement("link");
    link.rel = rel;
    link.href = href;
    document.head.append(link);
  }
  await import("./main.tsx");
}
