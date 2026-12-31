import { applyEdits, modify, parseTree, type Node } from "jsonc-parser";

export function jsonSettings(text: string) {
  const value = JSON.parse(text);
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error();
  // 同名のキーが複数ある設定では、編集する場所を一意に選べない。
  function check(node: Node) {
    if (node.type === "object") {
      const keys = node.children!.map(k => k.children![0]!.value);
      if (new Set(keys).size !== keys.length) throw new Error();
    }
    node.children?.forEach(check);
  }
  check(parseTree(text)!);
  return value;
}

export function editSetting(text: string, path: (string | number)[], value: unknown) {
  return applyEdits(text, modify(text, path, value, { formattingOptions: {
    insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n",
  } }));
}
