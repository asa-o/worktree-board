import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { source } from "../contracts.ts";
import { boardFile } from "../git/storage.ts";
import { integration } from "./install.ts";
import { questionMatcher } from "./setup.ts";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    db: { type: "string" }, hooks: { type: "string" }, mcp: { type: "string" },
    remove: { type: "string" }, apply: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("npm run integration -- <claude|codex> (--hooks <JSON> | --mcp <JSONまたはTOML>) [--db <DB>] [--remove <導入時の控え>] [--apply <確認番号>]");
  } else {
    const product = source.parse(positionals[0]);
    if (positionals.length !== 1 || !!values.hooks === !!values.mcp ||
        values.remove === "" || values.db === "") throw new Error();
    const action = integration(product, values.hooks ? "hooks" : "mcp", resolve(values.hooks || values.mcp!),
      boardFile(values.db), values.remove && resolve(values.remove));
    const { file, remove, changed, review, disabled, definition, code } = action.preview;
    console.log("対象 " + file);
    if (disabled) console.log("フック全体の無効化設定を維持します。");
    if (review.length) console.log("既存・変更済み・照合不能のため操作しません " + review.join("、"));
    if (changed.length) {
      console.log((remove ? "解除 " : "追加 ") + changed.join("、"));
      if (changed.includes("PreToolUse")) console.log("PreToolUse は matcher " + questionMatcher + " に限定します。");
      console.log(JSON.stringify(definition, null, 2));
    }
    if (product === "codex") console.log("別の設定元との重複と /hooks での信頼状態は製品側で確認してください。");
    if (values.apply !== undefined) {
      console.log("適用しました。設定と同じ場所の控え " + action.apply(values.apply));
    } else if (code) {
      console.log("変更はありません。適用する場合は同じコマンドの末尾に追加してください。 --apply " + code);
    } else console.log("変更はありません。");
  }
} catch {
  console.error("適用できません。--help、対象のパス・構文・権限、空き容量、控え、差分の再確認が必要です。");
  process.exitCode = 1;
}
