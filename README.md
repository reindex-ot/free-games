# 無料配布・セール一覧 (PWA)

Epic Games Store / Steam / Amazon Luna / GOG の無料配布（開発側の独自100%オフ配布を含む）、有料化予定の無料ゲーム（現在無料で有料化が告知・報道されたSteamタイトル）、無料配布と有料化予定をまとめた「無料まとめ」、40%以上オフのセール情報を表示する静的PWAです。サーバー不要で、データはブラウザから直接取得します。

## 公開方法（GitHub Pages）

1. このフォルダの中身をリポジトリ（例: `free-games`）のルートに置く
2. リポジトリの Settings → Pages → Source を「Deploy from a branch」、ブランチ `main` / フォルダ `/ (root)` にする
3. `https://<ユーザー名>.github.io/free-games/` で公開される

全パスが相対パスなので、サブパス配下でもそのまま動作します。PWAとしてホーム画面に追加でき、オフラインでも前回取得分を表示します。

## データ取得元

ブラウザからクロスオリジン取得できる（`Access-Control-Allow-Origin: *` を返す）情報源のみ使用しています。

- CheapShark API — Epic / Steam / GOG の $0 ディール（開発側配布を含む）とセール情報
- GamerPower API — Epic / Steam / GOG の配布情報（期限付き）
- gg.deals freebies RSS と、Steam開発者告知に絞ったGoogle News RSS検索 — 有料化予定の検出用。どちらのフィードもCORSヘッダーがないため、rss2json（Originを反映するRSS→JSON変換サービス）経由で取得します

LootScraper のフィード、Epic 公式API、Steam の appdetails / ニュースAPIはCORSヘッダーがなくブラウザから直接読めないため使っていません。そのため有料化予定は、現在も無料かどうかをブラウザ側で自動確認できません（有料化日・予定価格は告知・報道にある場合のみ表示し、受け取り前のストア確認を案内します）。Amazon Luna はブラウザから取得できる公開APIがないため、Prime Gaming へのリンクのみ表示し、「無料まとめ」にも含まれません。

## 注意

- 価格は米ドル表示で、日本のストア価格と異なる場合があります
- 受け取り期限は情報源の表記に基づくため、各ストアで最終確認してください
- 受け取り済みマークは端末の localStorage に保存されます
