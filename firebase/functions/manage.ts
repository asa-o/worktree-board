import { readFileSync } from "node:fs";
import { join } from "node:path";
import { initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { boardTarget } from "../../src/cloud-contract/environment.ts";
import { issue } from "./src/management.ts";

try {
  const base = join(process.env.LOCALAPPDATA!, "WorktreeBoard/firebase/production");
  const read = (name: string) => JSON.parse(readFileSync(join(base, "firebase-" + name + ".json"), "utf8"));
  const { projectId } = boardTarget.parse(read("target"));
  const { ownerUid } = read("server");
  if (!process.stdout.isTTY || process.env.FIRESTORE_EMULATOR_HOST || process.argv[2] !== "--project" ||
      process.argv[3] !== projectId || !ownerUid || typeof ownerUid !== "string") throw new Error();
  const code = await issue(getFirestore(initializeApp({ projectId })), ownerUid, Date.now());
  process.stdout.write("管理画面専用の引換コード（5分・1回限り）\n" + code + "\n");
} catch {
  console.error("管理コードを発行できません。端末、接続先、本人設定、配備権限を確認してください。");
  process.exitCode = 1;
}
