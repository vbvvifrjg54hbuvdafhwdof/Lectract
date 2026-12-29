# Lextract

完全オフライン動作を前提とした、英文読解・英和辞書・単語帳Webアプリ（PWA / GitHub Pages対応）です。

- **サーバー不要・APIキー不要**: 外部API、AIによる語義生成・要約・文脈絞り込み、アカウント登録、広告、解析は一切使用しません。
- **全語義提示**: 辞書に収録されている全語義を固定ソース順・元順序のまま表示し、読者自身が文脈に適した語義を判断できるようにします。
- **端末内保存**: 英文ライブラリ・フォルダ階層・読書位置・表示設定（全体 / フォルダ / 個別英文の3層継承）・登録済み単語帳・外部辞書・フォント・内蔵辞書キャッシュを IndexedDB に保存します。

## 公開方法（GitHub Pages）

1. このリポジトリを GitHub に Push します（リポジトリ名やユーザー名のハードコードはありません）。
2. GitHub の **Settings → Pages → Build and deployment → Source** で **GitHub Actions** を選択します。
3. `main` ブランチへの Push または Actions タブの手動実行により、`.github/workflows/deploy.yml`（Node.js 22 / Bun 1.4.5 / Python 3.11 固定）が以下を実行します。
   - `bun install --frozen-lockfile`（`@playwright/test` を `devDependencies` と `bun.lock` に固定済み）
   - `bun run typecheck`
   - `bun run typecheck:e2e`
   - `bun run test`
   - `bun run dict:validate`
   - `BASE_PATH=/${{ github.event.repository.name }}/ bun run build`
   - `dist/` の必須ファイル検証（`app-shell-manifest.json`・`variants.json` および `sw.js` による precache 含む）
   - `bunx playwright install --with-deps chromium` および `bunx playwright test`（E2E・実タッチ・合成 MDict/MDD・XSS・バックアップ/復元・永続プロファイル完全オフライン検証。失敗時はデプロイをブロックし artifact を保存）
   - GitHub Pages デプロイ

### サブパスでのローカルビルド・E2E確認

```bash
bun install --frozen-lockfile
bun run typecheck
bun run typecheck:e2e
bun run test
bun run dict:validate
BASE_PATH=/your-repo-name/ bun run build
bunx playwright install chromium
BASE_PATH=/your-repo-name/ bunx playwright test
```

ルート配信の場合は `BASE_PATH` の指定は不要です（既定値 `/`）。

## 内蔵辞書（Content v5 / Schema v2）の再構築・検証

内蔵辞書（`public/dict/`）は、以下のスクリプトで公式データソースから単独で再生成・検証できます。

```bash
bun run dict:build     # 公式ソース取得 → SQLite 構築
bun run dict:export    # SQLite → public/dict/ へ出力（SHA-256付き）
bun run dict:validate  # public/dict/ のサイズ・SHA-256・収録件数を検証
```

現行内蔵辞書（`5.0.0-a6593aa887`）の検証済み規模:
- 見出し語: 126,804（単語 83,907 / 複数語 42,897 / 分類済み熟語 3,384）
- 語義: 393,452
- 活用形: 58,486 語形 / 58,850 ペア
- 異綴・参照インデックス（`variants.json`）: 88,203 語形 / 96,469 ペア（循環防止・多段解決・複数参照先保持、参照先未収録 177 件は単独語義として保持）
- 熟語パターン: 42,893（アンカー 23,640 / 分離可能 230 / 受動態 240）
- 発音記号あり: 71,993 見出し語（元 IPA 表 125,927 語）
- 転送容量: 非圧縮 51.90 MB / gzip 圧縮約 15.05 MB

評価専用データセット（NGSL v1.2 / NAWL v1.2 / BSL v1.20 / STREUSLE UD test）は `tests/eval/` に SHA-256 マニフェスト付きで格納しています（辞書ビルド・配信物には含まれません）。

## オフライン英語NLP解析

`wink-nlp` (2.4.0) + `wink-eng-lite-web-model` (1.8.1)（ともに MIT License）を使用し、トークン化・文境界検出・UPOS品詞タグ付け・レンマ化・固有表現認識と、それに基づく浅い節/名詞句/受動態のルール補助解析をオフラインで実行します。

- 辞書の**全語義提示原則**は維持され、NLP出力は見出し語・熟語候補の検出と表示順序のみに使用し、語義の絞り込み・並び替え・強調は一切行いません。
- 完全な統計/ニューラル Universal Dependencies 依存構造パーサー（ラベル付き係り受け木）ではありません（事前学習済み UDPipe 2.5 英語モデルは CC BY-NC-SA 4.0 のため非採用）。
- 辞書ファイルの SHA-256 検証および JSON 解析は専用 Web Worker（`dictWorker.ts`）で非同期実行します。

## 外部辞書フォーマット対応状況

| 形式 | 状況 | 備考 |
| --- | --- | --- |
| TXT / TSV / CSV | 対応 | 自動/手動区切り、RFC-4180 複数行引用フィールド対応、UTF-8/Shift_JIS等自動判別 |
| JSON | 対応 | スキーマ形式および簡易オブジェクト形式に対応 |
| StarDict | 対応 | `.ifo` + `.idx`/`.idx.gz` + `.dict`/`.dict.dz`、`sametypesequence` 対応、`dictzip` RAヘッダー検出 |
| MDict (`.mdx` / `.mdd`) | 一部対応 | 非暗号化・非圧縮 / LZO1X / zlib の v1.2 / v2.0 `.mdx` と、同時選択した `.mdd` の安全な画像/音声リソース（PNG/JPEG/GIF/WebP/MP3/WAV/OGG/MP4、マジックバイト検証、`navigator.storage.estimate()` 連動の動的容量上限・OOM上限あり）の IndexedDB 保存、安全な Blob URL 表示/再生、および ZIP バックアップ/復元（上書き・統合ID再割当）に対応。暗号化・v3・SVG/HTML/外部URL・不正パスは拒否またはスキップ |
| EPWING | 未実装 | `CATALOG`/`CATALOGS` ヘッダー検査と未実装理由の表示のみ（HONMON本文圧縮・外字展開は未対応） |

HTML を含む語義は `<script>` / `<style>` を除去し、安全なプレーンテキストへ変換して保存します（MDX 画像・音声参照のみ正規化抽出後に Blob URL として安全に表示・再生し、`dangerouslySetInnerHTML` は一切使用しません）。

## ライセンス・出典

すべての同梱ライセンス全文は `licenses/` および `public/licenses/` に収録されており、アプリ内の「共通設定 → 辞書管理 → ライセンス全文」からオフラインで閲覧できます。

- **EJDict-hand** (`v2.1.0`): CC0 1.0 Universal (`EJDICT_CC0_LICENSE.txt`)
- **FreeDict + WikDict (eng-jpn)** (`2026.12.07`): CC BY-SA 4.0 (`FREEDICT_WIKDICT_COPYING.txt`)
- **Japanese Wiktionary (Kaikki/Wiktextract)**: CC BY-SA 4.0 (`JAWIKTIONARY_CC_BY_SA_LICENSE.txt`)
- **English Wiktionary Japanese Translations (Kaikki/Wiktextract)** (`2026-10-30`): CC BY-SA 4.0 (`ENWIKTIONARY_CC_BY_SA_LICENSE.txt`)
- **Japanese WordNet** (`v2.1`) + **OMW-en** (`2.0`): Japanese WordNet License / Princeton WordNet 3.0 License (`WNJA_LICENSE.txt`, `PRINCETON_WORDNET_LICENSE.txt`)
- **ipa-dict (en_US)**: MIT License (`IPA_DICT_MIT_LICENSE.txt`)
- **lemmatization-lists (en)**: ODbL (`LEMMATIZATION_ODBL_LICENSE.txt`)
- **wink-nlp / wink-eng-lite-web-model**: MIT License (`WINK_NLP_MIT_LICENSE.txt`)
- 評価専用（`tests/eval/`）: NGSL v1.2 / NAWL v1.2 / BSL v1.20 / STREUSLE UD test（いずれも CC BY-SA 4.0）
- まとめ: `THIRD_PARTY_NOTICES.md`

## 注意事項

- 初回オンラインアクセス時に Service Worker と内蔵辞書（gzip 圧縮約 15.05 MB）の保存が必要です。「共通設定」で Service Worker・アプリ本体・辞書（活用形・熟語・異綴参照含む）・ストレージ永続保護（`StorageManager.persist()`）の各状態を個別に確認できます。
- オフライン発音（Web Speech API）は `localService === true` の英語音声が確認できた場合のみ再生し、音声一覧が空または非ローカル音声のみの場合は安全のため再生を中止して通知します。
- ブラウザが永続ストレージ保護を許可していない場合、端末容量不足時にキャッシュやデータが消去される可能性があります。定期的な ZIP バックアップを推奨します。
- ネイティブ Android 版の配布・保守は終了しています。
