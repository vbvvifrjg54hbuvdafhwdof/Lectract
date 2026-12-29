# Lextract Third-Party Data & Software Notices

## 内蔵辞書・言語データ（Content v5 / Schema v2 — `5.0.0-a6593aa887`）

### 1. EJDict-hand (v2.1.0)
- **URL**: https://github.com/kujirahand/EJDict
- **License**: CC0 1.0 Universal (Public Domain)
- **License File**: `EJDICT_CC0_LICENSE.txt`
- **収録性質**: 英和一般辞書（品詞・可算/不可算・語法・発音記号付き、統合前 46,650 見出し語 / 89,882 語義）

### 2. FreeDict + WikDict (eng-jpn, 2026.12.07)
- **URL**: https://download.freedict.org/dictionaries/eng-jpn/2026.12.07/
- **Copyright**: (C) 2002-2026 Wiktionary contributors, (C) 2014-2026 Karl Bartel (WikDict)
- **Base Data**: Wiktionary.org via DBnary (Gilles Sérasset, 2015)
- **License**: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)
- **License File**: `FREEDICT_WIKDICT_COPYING.txt`
- **収録性質**: Wiktionary由来バイリンガル英和辞書（IPA・品詞・英語定義付き、37,934 見出し語 / 62,919 語義）
- **ShareAlike注記**: 改変・再配布時は同一ライセンス (CC BY-SA 4.0) および帰属表示を保持してください。

### 3. Japanese Wiktionary (ja-extract.jsonl.gz via Kaikki.org / Wiktextract)
- **URL**: https://kaikki.org/dictionary/downloads/ja/ja-extract.jsonl.gz
- **Upstream**: Japanese Wiktionary (https://ja.wiktionary.org/) — Wikimedia Foundation contributors
- **Extractor**: Wiktextract / kaikki.org (Tatu Ylonen, MIT License)
- **License**: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)（2023年6月以前の寄稿部分はCC BY-SA 3.0 / GFDL併用）
- **License File**: `JAWIKTIONARY_CC_BY_SA_LICENSE.txt`
- **収録性質**: 日本語版ウィクショナリー英語見出し語（41,251 見出し語 / 84,732 語義）。Content v5 では活用・異綴リダイレクト 21,207 件を `variants.json`（別インデックス）へ関係分類付きで移管し、参照先が辞書内に存在しない 177 件は単独語義を保持、明示的な `同義句:` ペア（`take advantage of`）のみ抽出。
- **ShareAlike注記**: 本データから派生した辞書シャードおよび `variants.json` の再配布時は CC BY-SA 4.0 および帰属表示を保持してください。

### 4. English Wiktionary Japanese Translations (kaikki.org-dictionary-English.jsonl.gz, 2026-10-30)
- **URL**: https://kaikki.org/dictionary/English/kaikki.org-dictionary-English.jsonl.gz
- **Upstream**: English Wiktionary (https://en.wiktionary.org/) — Wikimedia Foundation contributors
- **Extractor**: Wiktextract / kaikki.org (Tatu Ylonen, MIT License)
- **License**: Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)（2023年6月以前の寄稿部分はCC BY-SA 3.0 / GFDL併用）
- **License File**: `ENWIKTIONARY_CC_BY_SA_LICENSE.txt`
- **収録性質**: 英語版ウィクショナリー英語見出し語の日本語訳・成句・複合語・IPA・活用形・異綴参照（37,441 見出し語 / 46,813 語義 / 11,141 複数語見出し）
- **ShareAlike注記**: 本データから派生した辞書シャードおよび `variants.json` の再配布時は CC BY-SA 4.0 および帰属表示を保持してください。

### 5. Japanese WordNet v2.1 + OMW English WordNet 2.0 (ILI exact alignment)
- **WNJA URL**: https://github.com/bond-lab/wnja/releases/tag/v2.1
- **OMW-en URL**: https://github.com/omwn/omw-data/releases/tag/v2.0
- **Copyright**:
  - Japanese WordNet: 2009-2011 NICT / 2012-2026 Francis Bond, Takayuki Kuribayashi et al.
  - WordNet 3.0: Copyright 2006 by Princeton University. All rights reserved.
- **License**: Japanese WordNet License & Princeton WordNet 3.0 License
- **License Files**: `WNJA_LICENSE.txt`, `PRINCETON_WORDNET_LICENSE.txt`
- **収録性質**: Interlingual Index (ILI) で完全アライメントされた英語・日本語同義対応語彙（79,990 見出し語 / 109,106 語義、日本語定義・例文付き）

### 6. open-dict-data/ipa-dict (en_US)
- **URL**: https://github.com/open-dict-data/ipa-dict
- **Copyright**: (c) 2016 dohliam
- **License**: MIT License
- **License File**: `IPA_DICT_MIT_LICENSE.txt`
- **収録内訳**: 生データ 125,927 行（統合見出し語への発音記号付与済み合計 71,993 件）

### 7. michmech/lemmatization-lists (lemmatization-en.txt)
- **URL**: https://github.com/michmech/lemmatization-lists
- **License**: ODC Open Database License (ODbL)
- **License File**: `LEMMATIZATION_ODBL_LICENSE.txt`
- **補足**: `jawiktionary` / `enwiktionary` の `forms` 活用情報（CC BY-SA 4.0）および最小限の不規則変化補助表と統合（合計 58,850 ペア / 58,486 語形）。異綴・略語・縮約形等の参照関係（96,469 ペア / 88,203 語形）は `variants.json` に分離収録。

### 8. オフライン英語NLPライブラリ・モデル（wink-nlp + wink-eng-lite-web-model）
- **URL**: https://github.com/winkjs/wink-nlp , https://github.com/winkjs/wink-eng-lite-web-model
- **Versions**: `wink-nlp` 2.4.0 / `wink-eng-lite-web-model` 1.8.1
- **Copyright**: (c) 2017-25 GRAYPE Systems Private Limited
- **License**: MIT License
- **License File**: `WINK_NLP_MIT_LICENSE.txt`
- **用途と制限**: オフラインでのトークン化・文境界検出・UPOS品詞タグ付け・レンマ化・固有表現認識と、それに基づく浅い節/名詞句/受動態のルール補助解析に使用。完全な統計/ニューラル Universal Dependencies 依存構造パーサーではありません。なお、事前学習済み UDPipe 2.5 英語モデルは CC BY-NC-SA 4.0（非商用）のため採用していません。

### 9. 評価専用データセット（`tests/eval/` — アプリ本体・`public/dict/` 非同梱）
以下のデータセットは辞書収録率および自然英文熟語検出の再現可能な自動評価専用としてリポジトリ内 `tests/eval/` に配置しています（内蔵辞書構築・アプリ配信物には含まれません）。SHA-256 と出典URLは `tests/eval/manifest.json` に記録しています。
- **NGSL (New General Service List v1.2)** / **NAWL (New Academic Word List v1.2)** / **BSL (Business Service List v1.20)**: CC BY-SA 4.0 (https://www.newgeneralservicelist.com/)
- **STREUSLE (nert-nlp/streusle `test/streusle.ud_test.json`)**: CC BY-SA 4.0 (https://github.com/nert-nlp/streusle — ライセンス全文: `tests/eval/STREUSLE_LICENSE.txt`)

### 10. ライセンス全文のアプリ内閲覧
上記ライセンス全文は `public/licenses/` に同梱され、GitHub Pages 配信およびオフライン動作時に辞書管理画面から閲覧可能です。

## 主要ソフトウェアライブラリ (Web版)
- React, React DOM (MIT License)
- TypeScript, Vite (Apache 2.0 / MIT License)
- Tailwind CSS, Lucide React (MIT / ISC License)
- idb (ISC License)
- pako (MIT AND Zlib License)
- jszip (MIT OR GPLv3)
- vite-plugin-pwa / Workbox (MIT License)
- wink-nlp, wink-eng-lite-web-model (MIT License)
