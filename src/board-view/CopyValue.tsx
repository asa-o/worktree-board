import { useState } from "react";
import { Check, Copy } from "lucide-react";

export function CopyValue({ value, short = true }: { value: string; short?: boolean }) {
  const [result, setResult] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(value); setResult("コピーしました"); }
    catch { setResult("コピーできませんでした"); }
    setTimeout(() => setResult(""), 1800);
  }
  return <span className="copy">
    <code title={value}>{short ? value.slice(0, 12) : value}</code>
    <button type="button" aria-label={"コピー " + value} title="全文をコピー" onClick={copy}>{result ? <Check /> : <Copy />}</button>
    {result && <small role="status">{result}</small>}
  </span>;
}
