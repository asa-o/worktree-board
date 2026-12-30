import { parseArgs } from "node:util";
import { copyDatabase } from "./snapshot.ts";

try {
  const { values } = parseArgs({ options: {
    db: { type: "string" }, out: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("控え・別名復旧  npm run backup -- [--db <元のDB>] --out <新規ファイル>");
  } else {
    if (!values.out || values.db === "" || values.db === ":memory:") throw new Error();
    copyDatabase(values.db, values.out);
    console.log("DB の複製と整合性確認が完了しました。登録設定と受信箱は含みません。");
  }
} catch {
  console.error("複製できません。元の DB、新規の出力先、書き込み権限、空き容量を確認してください。");
  process.exitCode = 1;
}
