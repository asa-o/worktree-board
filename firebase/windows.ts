import { createHash, createPublicKey, verify } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { boardOrigin, boardTarget } from "../src/cloud-contract/environment.ts";
import { dpapi } from "../src/cloud/credentials.ts";
import { setupLink } from "../src/remote/installer.ts";

const version = z.string().regex(/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/)
  .refine(s => s.split(".").every(p => Number(p) <= 65535));
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const policy = z.strictObject({
  target: boardTarget, channel: z.enum(["test", "production"]), publicKey: z.string().max(1024),
  publisher: z.string().regex(/^[A-F0-9]{40}$/).optional(),
  current: version, releases: z.array(z.strictObject({ version, sha256: digest })).min(1).max(64),
});
type Target = z.infer<typeof boardTarget>;
type Channel = z.infer<typeof policy>["channel"];
// 個人用の確定記録は公開情報のみ。Web 単独配備では秘密鍵を開かない。
export const personalRelease = z.strictObject({
  target: boardTarget, version: version.refine(v => v.startsWith("1.0.")),
  publicKey: z.string().min(64).max(1024), sha256: digest,
});
export type PersonalRelease = z.infer<typeof personalRelease>;
export function currentRelease(dir: string) {
  const path = join(dir, "current.dpapi");
  if (existsSync(path)) return personalRelease.parse(JSON.parse(dpapi(read(path, 8192), false).toString()));
}
export const filename = "WorktreeBoard-x64-setup.exe";
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function requireValid(valid: unknown): asserts valid {
  if (!valid) throw new Error("Windows 配布物の署名、版と公開範囲を確認してください。");
}
function directory(path: string, names: string[]) {
  requireValid(lstatSync(path).isDirectory());
  const files = readdirSync(path);
  requireValid(files.length === names.length && files.every(f => names.includes(f)));
}
function read(path: string, limit: number) {
  const stat = lstatSync(path);
  requireValid(stat.isFile() && stat.size > 0 && stat.size <= limit);
  return readFileSync(path);
}
function decode(text: string) {
  const bytes = Buffer.from(text, "base64");
  requireValid(bytes.toString("base64") === text);
  return bytes;
}

// Tauri CLI が作る prehashed minisign。署名本体と、版を含むコメントの両方を標準 API で検証。
export function verifyRelease(bytes: Buffer, signature: string, publicKey: string, tag: string) {
  const pub = decode(publicKey).toString("utf8").trimEnd().split(/\r?\n/);
  const lines = decode(signature).toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
  requireValid(pub.length === 2 && lines.length === 4 &&
    lines[0] === "untrusted comment: signature from tauri secret key");
  const key = decode(pub[1]!), sig = decode(lines[1]!);
  requireValid(key.length === 42 && sig.length === 74 && key.toString("ascii", 0, 2) === "Ed" &&
    sig.toString("ascii", 0, 2) === "ED" && sig.subarray(2, 10).equals(key.subarray(2, 10)));
  const ed = createPublicKey({ type: "spki", format: "der",
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]) });
  const comment = lines[2]!.split("\t");
  requireValid(comment.length === 3 && /^trusted comment: timestamp:\d+$/.test(comment[0]!) &&
    comment[1] === "file:" + filename && comment[2] === "version:" + tag);
  const signed = sig.subarray(10);
  requireValid(verify(null, createHash("blake2b512").update(bytes).digest(), ed, signed) &&
    verify(null, Buffer.concat([signed, Buffer.from(lines[2]!.slice("trusted comment: ".length))]), ed, decode(lines[3]!)));
}

function inspectExe(file: string, tag: string, binding: string, publisher?: string) {
  // 実行せず、署名で覆われた PE の版情報を取得する。発行元は Windows の信頼検査と指紋を併用。
  const script = [
    "$ErrorActionPreference='Stop'",
    "$v=[Diagnostics.FileVersionInfo]::GetVersionInfo($env:WTB_INSPECT)",
    "$p=''",
    ...(publisher ? ["$s=Get-AuthenticodeSignature -LiteralPath $env:WTB_INSPECT",
      "if($s.Status -ne 'Valid' -or $s.SignatureType -ne 'Authenticode'){exit 1}", "$p=$s.SignerCertificate.Thumbprint"] : []),
    "Write-Output ($v.ProductName+'|'+$v.FileVersion+'|'+$v.Comments+'|'+$p)",
  ].join("\n");
  const result = execFileSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 20000, windowsHide: true,
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WTB_INSPECT: file } });
  requireValid(result.trim() === [binding.startsWith("test-") ? "Worktree Board Probe" : "Worktree Board", tag, binding, publisher ?? ""].join("|"));
}

export function inspectArchive(root: string, target: Target, channel: Channel, output?: string) {
  const config = policy.parse(JSON.parse(read(join(root, "windows.json"), 32768).toString("utf8")));
  const dest = JSON.stringify(boardTarget.parse(target));
  requireValid(config.channel === channel && JSON.stringify(config.target) === dest);
  if (channel === "test") requireValid(!config.publisher && target.projectId === "fictional-board" &&
    target.boardDomain === "board.example.com" && target.region === "asia-northeast1");
  else requireValid(config.publisher && target.projectId !== "fictional-board" && !target.boardDomain.endsWith(".example.com"));
  return inspectFiles(root, target, channel, config, output);
}

export function addPersonal(root: string, target: Target, out: string, candidate?: PersonalRelease) {
  const entry = candidate ? personalRelease.parse(candidate) : currentRelease(root);
  if (!entry) return;
  requireValid(JSON.stringify(entry.target) === JSON.stringify(boardTarget.parse(target)) &&
    target.projectId !== "fictional-board" && !target.boardDomain.endsWith(".example.com"));
  requireValid(!existsSync(join(out, "downloads")) && !existsSync(join(out, "updates")));
  inspectFiles(root, target, "personal", {
    current: entry.version, releases: [{ version: entry.version, sha256: entry.sha256 }], publicKey: entry.publicKey,
  }, out);
}

function inspectFiles(root: string, target: Target, channel: Channel | "personal",
  config: Pick<z.infer<typeof policy>, "current" | "releases" | "publicKey" | "publisher">, output?: string) {
  const dest = JSON.stringify(boardTarget.parse(target));
  const archive = join(root, "windows");
  const tags = config.releases.map(item => item.version);
  requireValid(new Set(tags).size === tags.length && tags.includes(config.current));
  if (channel === "personal") requireValid(lstatSync(archive).isDirectory());
  else directory(archive, tags);
  const origin = boardOrigin(target.boardDomain);
  let latest;
  for (const item of config.releases) {
    const tag = item.version, dir = join(archive, tag);
    directory(dir, [filename, filename + ".sig"]);
    const exe = join(dir, filename);
    const bytes = read(exe, 128 * 1024 ** 2);
    const signature = read(exe + ".sig", 4096).toString("utf8");
    requireValid(sha(bytes) === item.sha256);
    verifyRelease(bytes, signature, config.publicKey, tag);
    if (output) {
      const folder = join(output, "downloads", tag);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, filename), bytes, { flag: "wx" });
      writeFileSync(join(folder, filename + ".sig"), signature, { flag: "wx" });
    }
    inspectExe(output ? join(output, "downloads", tag, filename) : exe, tag,
      channel + "-x64-" + sha(dest), config.publisher);
    if (tag === config.current) {
      const url = origin + "/downloads/" + tag + "/" + filename;
      latest = { version: tag, platforms: { "windows-x86_64": { url, signature } } };
      requireValid(origin + setupLink(latest, origin).path === url);
    }
  }
  if (output) {
    const updates = join(output, "updates/stable");
    mkdirSync(updates, { recursive: true });
    writeFileSync(join(updates, "latest.json"), JSON.stringify(latest), { flag: "wx" });
  }
  return latest!;
}

export function addWindows(root: string, target: Target, out: string, required: boolean, channel: Channel) {
  if (!required && !existsSync(join(root, "windows.json")) && !existsSync(join(root, "windows"))) return;
  requireValid(required);
  requireValid(!existsSync(join(out, "downloads")) && !existsSync(join(out, "updates")));
  inspectArchive(root, target, channel, out);
}
