import { z } from "zod";

interface Hints {
  mobile: boolean;
  platform: string;
  getHighEntropyValues: (names: string[]) => Promise<{ architecture?: string; bitness?: string; platformVersion?: string }>;
}

// Microsoft の UA-CH による識別に従う。User-Agent 文字列だけで版や ARM64 を推測しない。
export async function supportsSetup(hints: Hints | undefined) {
  if (!hints || hints.mobile || hints.platform !== "Windows") return false;
  try {
    const { platformVersion, architecture, bitness } =
      await hints.getHighEntropyValues(["platformVersion", "architecture", "bitness"]);
    return !!platformVersion && /^\d+\.\d+\.\d+$/.test(platformVersion) &&
      Number(platformVersion.split(".")[0]) >= 13 && architecture === "x86" && bitness === "64";
  } catch { return false; }
}

const release = z.object({
  version: z.string().regex(/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/),
  platforms: z.object({
    "windows-x86_64": z.object({
      url: z.string().max(512),
      signature: z.string().min(64).max(4096).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    }),
  }),
});

export function setupLink(data: unknown, origin: string) {
  const value = release.parse(data);
  const path = "/downloads/" + value.version + "/WorktreeBoard-x64-setup.exe";
  if (value.platforms["windows-x86_64"].url !== origin + path) throw new Error("配布先が異なります。");
  return { version: value.version, path };
}

export async function downloadInfo(signal: AbortSignal) {
  const hints = (navigator as Navigator & { userAgentData?: Hints }).userAgentData;
  if (!await supportsSetup(hints)) return;
  const response = await fetch("/updates/stable/latest.json", {
    mode: "same-origin", redirect: "error", cache: "no-cache", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("application/json")) throw new Error();
  return setupLink(await response.json(), location.origin);
}
