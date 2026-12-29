// 終了時に渡された最終文だけを使う。手順の例や任意の提案を避け、明示的な依頼に絞る。
export function asksForAction(message: unknown) {
  if (typeof message !== "string") return false;
  const tail = message.slice(-4096).replace(/```[\s\S]*?(?:```|$)/g, "\n")
    .replace(/^\s*>.*$/gm, "").replace(/[*_～~]/g, "").replace(/[ \t]+/g, " ");
  const sentences = tail.split(/[。！？!\n]|\.\s/).map(s => s.trim()).filter(Boolean).slice(-5);
  for (const sentence of sentences.reverse()) {
    if (/(?:必要(?:であれ|なら|に応じ)|場合は|任意で|よろしければ|もしよければ|お好みで|if (?:needed|necessary|you want))/i.test(sentence)) continue;
    if (/(?:ログイン|サインイン|認証|操作|承認)(?:が|は|を)?(?:完了しました|済みです|成功しました|不要です)/.test(sentence)) return false;
    const text = sentence.replace(/\s/g, "").replace(/[.？?]$/, "");
    if (/\bplease (?:manually )?(?:(?:sign|log) in\b|complete (?:the )?(?:sign-in|login|authentication|verification)\b|(?:click|tap|approve|allow)\b.{0,60}\b(?:browser|device|phone|prompt|button)\b)/i.test(sentence)) return true;
    const action = text.replace(/(?:ください|下さい|いただけますか|もらえますか|くださいませんか|を?お願い(?:いた)?します)$/, "");
    if (action === text) continue;
    if (/(?:ログイン|サインイン|認証|手動操作|ブラウザ操作|画面操作)(?:の?(?:作業|手続き|操作))?(?:を(?:完了|実行))?(?:して|を行って|を済ませて|を進めて)?$/.test(action)) return true;
    if (/(?:ログイン|サインイン|認証|操作)(?:の)?(?:完了)?(?:後|が終わったら|が済んだら|できたら|したら|が完了したら).{0,52}(?:お知らせ|連絡|返信|教えて)/.test(action)) return true;
    const manual = /(?:ブラウザ|画面|端末|スマホ|実機|ダイアログ|ポップアップ|本人確認|二段階|2段階|手動で|ご自身で|ボタン|「[^」]+」|【[^】]+】)/;
    if (manual.test(action) && /(?:(?:クリック|タップ|操作|入力|選択|許可|承認|接続|インストール|再起動|有効化|解除|実行|起動)(?:して)?|押して|開いて)$/.test(action)) return true;
  }
  return false;
}
