// アンインストール対象の Node.js は使用せず、使い捨て VM の一時領域に複製したものだけを使う。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { LOCALAPPDATA: local, USERNAME, TEMP } = process.env;
assert.equal(import.meta.dirname, "C:\\Tests");
assert.equal(process.execPath.toLowerCase(), join(TEMP, "node.exe").toLowerCase());
assert.equal(USERNAME, "BoardProbe");
assert.ok(existsSync("C:/Input/verify.exe"));
const base = join(local, "Worktree Board W1");
const remove = join(base, "Uninstall.exe");
assert.ok(existsSync(remove));
const step = phase => writeFileSync("C:/Result/uninstalled.txt", phase);
step("署名済みの試験版を確認");
execFileSync(join(base, "versions/0.0.1/node.exe"), ["--disable-warning=ExperimentalWarning", "C:/Tests/guest.mjs", "--integration"],
  { windowsHide: true, stdio: "ignore", timeout: 200000 });
step("保存前");
const codex = join(base, "試験ユーザー/.codex");
const hooks = join(codex, "hooks.json");
const installed = JSON.parse(readFileSync(hooks, "utf8"));
assert.ok(installed.hooks.UserPromptSubmit);
const extra = join(base, "versions/0.0.2/sample.json");
writeFileSync(extra, "sample", { flag: "wx" });
const files = [extra, join(base, "試験.sqlite"), join(base, "試験.sqlite.json"),
  join(base, "試験.sqlite.hooks/registry.json"), join(local, "WorktreeBoard/resident-location.json")];
const before = files.map(file => readFileSync(file));
const powershell = script => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  "$ErrorActionPreference='Stop';$key='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';" + script],
  { windowsHide: true, env: { ...process.env, CODEX_HOME: codex, BOARD_REMOVE: remove, BOARD_BOOT: '"' + join(base, "worktree-board.exe") + '" --logon' },
    timeout: 30000, stdio: "ignore" });
step("解除前");
powershell("if (!(Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null };" +
  "New-ItemProperty -LiteralPath $key -Name WorktreeBoardW1 -PropertyType String -Value $env:BOARD_BOOT");
step("解除中");
powershell("$app=Start-Process -FilePath $env:BOARD_REMOVE -WindowStyle Hidden -ArgumentList '/S' -Wait -PassThru;" +
  "if ($app.ExitCode) {exit 1}");
step("ログオン登録を確認");
powershell("if ((Get-ItemProperty -LiteralPath $key).WorktreeBoardW1) { exit 1 }");
step("プログラムの解除を確認");
for (const file of ["Uninstall.exe", "worktree-board.exe", "worktree-board-bridge.exe", "WebView2Loader.dll",
  "active-version.txt", "versions/0.0.1/node.exe", "versions/0.0.2/node.exe"]) {
  assert.ok(!existsSync(join(base, file)));
}
step("試験用データを確認");
files.forEach((file, i) => assert.ok(readFileSync(file).equals(before[i])));
step("後から変更した設定を確認");
assert.deepEqual(JSON.parse(readFileSync(hooks, "utf8")), { hooks: { Stop: installed.hooks.Stop }, sample: true });
step("ok");
