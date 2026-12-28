import type { Readable } from "node:stream";

// 入力不備のときも、例外メッセージに入力の断片を含めない。
export async function readJson(input: Readable, limit = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of input) {
      bytes += chunk.length;
      if (bytes > limit) return;
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return;
  }
}
