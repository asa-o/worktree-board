import { answer, challenge, failure, hello, protocol, randomId, receipt, type Failure } from "../cloud-contract/browser.ts";

export let permitLabel = "";
let end: ((reason: Failure) => void) | undefined;
export function expired() { end?.("expired"); }

// API の鍵はこのフレームのメモリだけに置く。親には署名済みの応答だけを返す。
export async function browserSession(site: string): Promise<string | undefined> {
  const { port1: port, port2 } = new MessageChannel();
  const controller = new AbortController();
  let token: string | undefined, stopped = false;
  const release = (secret: string) => {
    void fetch("/pc/close", { method: "POST", mode: "same-origin", redirect: "error", keepalive: true,
      headers: { authorization: "Bearer " + secret } }).catch(() => {});
  };
  return new Promise(resolve => {
    function stop(reason: Failure) {
      if (stopped) return;
      stopped = true;
      if (token) release(token);
      controller.abort();
      port.postMessage({ reason });
      port.close();
      resolve(undefined);
    }
    end = stop;
    window.addEventListener("pagehide", () => stop("expired"), { once: true });
    let phase: "start" | "finish" | "accepted" | "busy" = "start";
    port.onmessage = async ({ data }) => {
      if (stopped) return;
      if (data === "close") return stop("expired");
      if (phase === "accepted" && data === "activate") {
        phase = "start";
        resolve(token);
        return;
      }
      if (phase !== "start" && phase !== "finish") return stop("invalid");
      const step = phase;
      phase = "busy";
      try {
        const value = step === "start" ? hello.parse(data) : answer.parse(data);
        const response = await fetch("/pc/" + step, {
          method: "POST", mode: "same-origin", redirect: "error",
          headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
          signal: controller.signal, body: JSON.stringify(value),
        });
        if (!response.ok) return stop(response.status === 404 ? "version" : "offline");
        const body = await response.json();
        if (body.reason) return stop(failure.parse(body.reason));
        if (step === "start") {
          phase = "finish";
          const result = challenge.parse(body);
          if (result.purpose !== "renew") permitLabel = result.purpose === "once" ? "今回の接続" : "許可 " + result.permit.slice(0, 8);
          port.postMessage(result);
        } else {
          token = randomId.parse(body.token);
          if (stopped) return release(token);
          phase = "accepted";
          port.postMessage(receipt.parse(body.receipt));
        }
      } catch { stop("offline"); }
    };
    window.parent.postMessage({ board: "browser", version: protocol }, site, [port2]);
  });
}
