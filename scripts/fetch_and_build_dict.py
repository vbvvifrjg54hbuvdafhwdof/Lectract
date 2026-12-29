#!/usr/bin/env python3
"""
Lextract 内蔵統合辞書ビルドスクリプト (再現可能・監査対応版 / Content v3)

取得元 (すべて正規の公開データ・再配布可能ライセンス):
1. EJDict-hand v2.1.0 (CC0 1.0 Public Domain)
   https://github.com/kujirahand/EJDict/releases/tag/v2.1.0
2. FreeDict + WikDict eng-jpn 2026.12.07 (CC BY-SA 4.0)
   https://download.freedict.org/dictionaries/eng-jpn/2026.12.07/
3. Japanese Wiktionary (via Kaikki.org / Wiktextract ja-extract.jsonl.gz) (CC BY-SA 4.0)
   https://kaikki.org/dictionary/downloads/ja/ja-extract.jsonl.gz
4. Japanese WordNet v2.1 + OMW English WordNet 2.0 (ILI exact alignment)
   - WNJA v2.1: https://github.com/bond-lab/wnja/releases/download/v2.1/wnja-2.1.tar.xz (Japanese WordNet License / NICT)
   - OMW-en 2.0: https://github.com/omwn/omw-data/releases/download/v2.0/omw-en-2.0.tar.xz (Princeton WordNet 3.0 License)
5. open-dict-data/ipa-dict en_US (MIT License)
   https://github.com/open-dict-data/ipa-dict
6. michmech/lemmatization-lists lemmatization-en.txt (ODbL)
   https://github.com/michmech/lemmatization-lists

使い方:
  python3 scripts/fetch_and_build_dict.py [--raw-dir /tmp/lextract_audit]
"""

from __future__ import annotations

import argparse
import datetime
import gzip
import hashlib
import html
import json
import re
import sqlite3
import struct
import tarfile
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter, defaultdict
from html.parser import HTMLParser
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
DEFAULT_OUT_DB = Path("/tmp/lextract_dict_v3.db")
DEFAULT_META_OUT = Path("/tmp/dictionary_metadata_v3.json")
DEFAULT_LICENSES_DIR = REPO_ROOT / "licenses"
DEFAULT_ASSET_LICENSES_DIR = REPO_ROOT / "public" / "licenses"

EJDICT_URL = "https://github.com/kujirahand/EJDict/releases/download/v2.1.0/ejdic-hand-txt.zip"
EJDICT_LICENSE_URL = "https://raw.githubusercontent.com/kujirahand/EJDict/master/LICENSE"
FREEDICT_URL = "https://download.freedict.org/dictionaries/eng-jpn/2026.12.07/freedict-eng-jpn-2026.12.07.stardict.tar.xz"
JAWIKT_URL = "https://kaikki.org/dictionary/downloads/ja/ja-extract.jsonl.gz"
ENWIKT_URL = "https://kaikki.org/dictionary/English/kaikki.org-dictionary-English.jsonl.gz"
WNJA_V21_URL = "https://github.com/bond-lab/wnja/releases/download/v2.1/wnja-2.1.tar.xz"
OMW_EN_V20_URL = "https://github.com/omwn/omw-data/releases/download/v2.0/omw-en-2.0.tar.xz"
IPA_URL = "https://raw.githubusercontent.com/open-dict-data/ipa-dict/master/data/en_US.txt"
IPA_LICENSE_URL = "https://raw.githubusercontent.com/open-dict-data/ipa-dict/master/LICENSE"
LEMMA_URL = "https://raw.githubusercontent.com/michmech/lemmatization-lists/master/lemmatization-en.txt"
LEMMA_LICENSE_URL = "https://raw.githubusercontent.com/michmech/lemmatization-lists/master/LICENCE"

# 出典表示順（固定・文脈によって変更しない）
SOURCE_ORDER = {
    "ejdict": 1,
    "freedict_wikdict": 2,
    "jawiktionary": 3,
    "enwiktionary": 4,
    "wnja": 5,
}

JAWIKT_REDIRECT_ONLY_RE = re.compile(
    r"^([A-Za-z0-9'’\-\s]+?)の((?:複数形|過去形|過去分詞[形型]?|現在分詞[形型]?|三人称単数現在[形型]?|比較級|最上級|異綴り?|異形|略称|省略形|短縮形|頭字語|活用形)(?:[・,、/](?:複数形|過去形|過去分詞[形型]?|現在分詞[形型]?|三人称単数現在[形型]?|比較級|最上級|異綴り?|異形|略称|省略形|短縮形|頭字語|活用形))*)[。．.]?$"
)

JAWIKT_EXPLICIT_SYN_PHRASE_RE = re.compile(
    r"^(?:同義句|類義句|同義表現|同義の成句)[:：]\s*([A-Za-z][A-Za-z0-9'’\-\s]{1,80}?)[。．.]?$"
)

def classify_ja_redirect_relation(label: str, variant_form: str, target_hw: str, tags: set[str]) -> str:
    tag_low = {t.lower() for t in tags}
    if any(k in label for k in ("異綴",)):
        if any(t in tag_low for t in ("us", "american", "uk", "british", "commonwealth", "england", "australia", "canada")):
            return "us_uk_variant"
        return "spelling_variant"
    if any(k in label for k in ("短縮形",)):
        return "contraction"
    if any(k in label for k in ("略称", "省略形", "頭字語")):
        return "abbreviation"
    if any(k in label for k in ("異形",)):
        if " " in variant_form or " " in target_hw:
            return "multi_word_variant"
        return "alt_form"
    if any(k in label for k in ("複数形", "過去形", "過去分詞", "現在分詞", "三人称単数現在", "比較級", "最上級", "活用形")):
        return "inflection"
    if " " in variant_form or " " in target_hw:
        return "multi_word_variant"
    return "cross_ref"

def classify_enwikt_redirect_relation(kind: str, variant_form: str, target_hw: str, tags: set[str]) -> str:
    tag_low = {t.lower() for t in tags}
    if "contraction" in tag_low:
        return "contraction"
    if any(t in tag_low for t in ("abbreviation", "initialism", "acronym", "clipping", "ellipsis")):
        return "abbreviation"
    if kind == "alt_of":
        if any(t in tag_low for t in ("us", "american", "uk", "british", "commonwealth")):
            return "us_uk_variant"
        if " " in variant_form or " " in target_hw:
            return "multi_word_variant"
        return "spelling_variant"
    if any(t in tag_low for t in ("plural", "past", "participle", "present", "third-person", "comparative", "superlative")):
        return "inflection"
    if " " in variant_form or " " in target_hw:
        return "multi_word_variant"
    return "alt_form"

JAWIKT_POS_MAP = {
    "noun": "名詞",
    "verb": "動詞",
    "adj": "形容詞",
    "adv": "副詞",
    "prep": "前置詞",
    "conj": "接続詞",
    "intj": "間投詞",
    "pron": "代名詞",
    "det": "限定詞",
    "article": "冠詞",
    "num": "数詞",
    "particle": "不変化詞",
    "postp": "後置詞",
    "phrase": "熟語・表現",
    "proverb": "ことわざ",
    "contraction": "短縮形",
    "abbrev": "略語",
    "prefix": "接頭辞",
    "suffix": "接尾辞",
    "name": "固有名詞",
    "symbol": "記号",
}

JAWIKT_INFLECTION_TAG_SETS = [
    {"plural"},
    {"past"},
    {"past", "participle"},
    {"present", "participle"},
    {"third-person", "singular", "present"},
    {"comparative"},
    {"superlative"},
]

JAWIKT_LICENSE_TEXT = """Japanese Wiktionary (ja-extract.jsonl.gz via Kaikki.org / Wiktextract)
Source URL: https://kaikki.org/dictionary/downloads/ja/ja-extract.jsonl.gz
Upstream: Japanese Wiktionary (https://ja.wiktionary.org/) — Wikimedia Foundation contributors
Extractor: Wiktextract / kaikki.org (Tatu Ylonen, MIT License)

License:
All structured dictionary text extracted from Japanese Wiktionary is distributed
under the Creative Commons Attribution-ShareAlike 4.0 International License
(CC BY-SA 4.0):
  https://creativecommons.org/licenses/by-sa/4.0/
(Portions originally authored before June 2023 may also be available under CC BY-SA 3.0
and/or the GNU Free Documentation License (GFDL).)

Attribution & ShareAlike Notice:
In Lextract, extracted English->Japanese headwords, senses, examples, IPA pronunciations,
and morphological forms are preserved without AI rewriting or contextual filtering.
Any redistribution of derivative dictionary JSON shards derived from this source remains
available under CC BY-SA 4.0.
"""

ENWIKT_LICENSE_TEXT = """English Wiktionary — Japanese Translations Subset (via Kaikki.org / Wiktextract)
Source URL: https://kaikki.org/dictionary/English/kaikki.org-dictionary-English.jsonl.gz
Upstream: English Wiktionary (https://en.wiktionary.org/) — Wikimedia Foundation contributors
Extractor: Wiktextract / kaikki.org (Tatu Ylonen, MIT License)

License:
All structured dictionary text extracted from English Wiktionary is distributed
under the Creative Commons Attribution-ShareAlike 4.0 International License
(CC BY-SA 4.0):
  https://creativecommons.org/licenses/by-sa/4.0/
(Portions originally authored before June 2023 may also be available under CC BY-SA 3.0
and/or the GNU Free Documentation License (GFDL).)

Attribution & ShareAlike Notice:
In Lextract, only English entries carrying explicit human-authored Japanese translations
(translations[].lang_code == 'ja' or code == 'ja') are imported, preserving original gloss
context without AI translation, rewriting, summarization, or contextual filtering.
Any redistribution of derivative dictionary JSON shards derived from this source remains
available under CC BY-SA 4.0.
"""

# CJK統合漢字（拡張A〜G含む）＋仮名検出正規表現
JA_CHAR_RE = re.compile(
    r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3005\u3006\u30fc\U00020000-\U0002ebef\U00030000-\U0003134f]"
)

EJDICT_POS_MAP = {
    "名": "名詞",
    "C": "可算名詞",
    "U": "不可算名詞",
    "動": "動詞",
    "自": "自動詞",
    "他": "他動詞",
    "形": "形容詞",
    "副": "副詞",
    "前": "前置詞",
    "接": "接続詞",
    "間": "間投詞",
    "助": "助動詞",
    "代": "代名詞",
    "冠": "冠詞",
    "固": "固有名詞",
    "略": "略語",
    "接頭": "接頭辞",
    "接尾": "接尾辞",
    "縮": "短縮形",
}

FREEDICT_POS_MAP = {
    "noun": "名詞",
    "verb": "動詞",
    "adjective": "形容詞",
    "adj": "形容詞",
    "adverb": "副詞",
    "adv": "副詞",
    "preposition": "前置詞",
    "conjunction": "接続詞",
    "interjection": "間投詞",
    "pronoun": "代名詞",
    "determiner": "限定詞",
    "article": "冠詞",
    "numeral": "数詞",
    "particle": "不変化詞",
    "phrase": "熟語・表現",
    "proverb": "ことわざ",
    "contraction": "短縮形",
    "abbreviation": "略語",
    "prefix": "接頭辞",
    "suffix": "接尾辞",
    "proper noun": "固有名詞",
}

WN_POS_MAP = {
    "n": "名詞",
    "v": "動詞",
    "a": "形容詞",
    "s": "形容詞",
    "r": "副詞",
}

ARTICLES = {"a", "an", "the"}
REFLEXIVES = {"oneself", "yourself", "himself", "herself", "themselves", "myself", "ourselves", "itself"}
PLACEHOLDERS = {"sb", "sth", "sb's", "one's", "somebody", "something", "someone"} | REFLEXIVES

STOPWORDS = {
    "a", "an", "the", "of", "to", "in", "on", "at", "by", "for", "with", "into",
    "from", "out", "up", "down", "off", "over", "under", "about", "as", "and",
    "or", "but", "be", "is", "are", "was", "were", "been", "being", "it", "its",
    "one", "ones", "one's", "sb", "sth", "sb's", "somebody", "something",
    "someone", "yourself", "oneself", "himself", "herself", "themselves", "this",
    "that", "these", "those", "my", "your", "his", "her", "our", "their", "so",
}

VERB_STARTERS = {
    "take", "make", "give", "get", "put", "set", "run", "keep", "hold", "bring",
    "come", "go", "have", "do", "turn", "look", "fall", "break", "call", "carry",
    "cut", "draw", "drop", "find", "hand", "hang", "lay", "lead", "leave", "let",
    "live", "move", "open", "pass", "pay", "pick", "play", "pull", "push", "read",
    "see", "send", "show", "sit", "stand", "stay", "step", "stick", "stop", "strike",
    "throw", "try", "use", "walk", "watch", "work", "write", "bear", "catch",
    "clear", "close", "count", "deal", "drive", "eat", "face", "feel", "fill",
    "fit", "fix", "fly", "follow", "grow", "hear", "hit", "know", "lose", "mean",
    "meet", "mind", "miss", "raise", "reach", "rest", "rise", "save", "say", "sell",
    "serve", "shake", "shoot", "shut", "sing", "sleep", "speak", "spend", "spread",
    "start", "steal", "sweep", "talk", "teach", "tear", "tell", "think", "touch",
    "treat", "wait", "wear", "win", "add", "ask", "back", "beat", "blow", "build",
    "buy", "calm", "check", "cheer", "clean", "cross", "depend", "figure", "finish",
    "force", "heat", "help", "hurry", "kick", "knock", "lock", "mark", "mess",
    "mix", "plug", "point", "refer", "rely", "rip", "rule", "screw", "slow",
    "sort", "speed", "spell", "stir", "sum", "switch", "tie", "wake", "warm",
    "wash", "wind", "wipe", "wrap", "agree", "apply", "belong", "believe", "care",
    "consist", "end", "enjoy", "escape", "explain", "listen", "occur", "result",
    "seem", "suffer", "trust", "wonder",
}

PARTICLES = {
    "up", "down", "out", "in", "on", "off", "away", "back", "over", "through",
    "along", "around", "about", "across", "apart", "aside", "by", "ahead", "under",
}

PREPOSITIONS = {
    "of", "to", "in", "on", "at", "by", "for", "with", "into", "onto", "from",
    "about", "after", "against", "upon", "under", "over", "between", "among",
    "through", "without", "within", "during", "before", "beyond", "across",
}

# 明示的な分離可能他動詞句動詞（[verb] [NP/pronoun] [particle] を許可）
SEPARABLE_PHRASAL_VERBS = {
    "add up", "ask out", "back up", "beat up", "blow up", "break down", "break up",
    "bring about", "bring back", "bring down", "bring in", "bring out", "bring up",
    "build up", "buy out", "call back", "call off", "call up", "calm down", "carry out",
    "check out", "cheer up", "clean out", "clean up", "clear out", "clear up",
    "close down", "close up", "cross out", "cut back", "cut down", "cut off", "cut out",
    "cut up", "do over", "draw up", "drive away", "drop off", "eat up", "fill in",
    "fill out", "fill up", "find out", "figure out", "finish off", "fix up", "get back",
    "give away", "give back", "give out", "give up", "hand back", "hand in", "hand out",
    "hand over", "hang up", "heat up", "hold back", "hold up", "keep down", "keep out",
    "keep up", "kick out", "knock out", "lay off", "leave out", "let down", "let in",
    "let out", "light up", "lock up", "look up", "make up", "mark down", "mess up",
    "mix up", "open up", "pass on", "pass out", "pay back", "pay off", "pick out",
    "pick up", "plug in", "point out", "pull down", "pull off", "pull out", "pull up",
    "push back", "put aside", "put away", "put back", "put down", "put forward",
    "put in", "put off", "put on", "put out", "put together", "put up", "read out",
    "rip off", "rule out", "save up", "screw up", "send back", "send out", "set aside",
    "set down", "set off", "set out", "set up", "show off", "shut down", "shut off",
    "slow down", "sort out", "speed up", "spell out", "start up", "stir up", "sum up",
    "switch off", "switch on", "take apart", "take away", "take back", "take down",
    "take in", "take off", "take on", "take out", "take over", "take up", "tear down",
    "tear up", "think over", "throw away", "throw out", "tie up", "try on", "try out",
    "turn around", "turn back", "turn down", "turn off", "turn on", "turn out",
    "turn over", "turn up", "use up", "wake up", "warm up", "wash up", "wear out",
    "wind up", "wipe out", "work out", "wrap up", "write down",
}

# 明示的な分離可能動詞熟語（動詞直後に目的語NPの挿入を許可: slot_after_index = 0）
SEPARABLE_VERB_IDIOMS = {
    "take into account", "take into consideration", "bring to mind",
    "bring to an end", "keep in mind", "bear in mind", "put into practice",
    "put in charge", "put to use", "set in motion", "call into question",
    "throw into doubt", "hold in contempt", "turn upside down",
    "leave out in the cold", "put at risk", "put in mind", "take to heart",
    "bring into play", "bring into effect", "bring to light", "bring to life",
    "bring to bear", "bring to a close", "put to death", "put to shame",
    "put to sleep", "take for granted",
}

# 明示的な非分離熟語・前置詞動詞（目的語挿入を厳格に禁止）
NON_SEPARABLE_IDIOMS = {
    "look forward to", "get rid of", "keep an eye on", "run into", "come across",
    "come up with", "get along with", "get over", "get into", "get out of",
    "look after", "look into", "look for", "look out for", "deal with",
    "depend on", "rely on", "believe in", "consist of", "result in", "lead to",
    "refer to", "belong to", "account for", "care for", "go through", "go over",
    "go into", "go after", "live up to", "catch up with", "keep up with",
    "put up with", "run out of", "take care of", "take part in", "take part",
    "take place", "take advantage of", "pay attention to", "make use of",
    "make sense of", "make fun of", "make up for", "find fault with",
    "stand up for", "stand for", "stay away from", "hear from", "hear of",
    "wait for", "work on", "agree with", "wait on", "fall for", "fall behind",
    "break into", "turn into", "call for", "call on", "pass away", "give in",
    "make an effort", "make a decision", "make a mistake", "make a difference",
    "make progress", "make sense", "take a look", "take a break", "take a walk",
    "keep track of", "lose track of", "run short of", "get used to",
    "be used to", "look down on", "look up to", "come down with",
    "face up to", "cut down on", "check in", "check out of", "break out",
    "drop out of", "fall apart", "get away with", "give up on", "grow up",
}

# 受動態を自然に許可する熟語（明示リスト＋分離可能他動詞句動詞）
PASSIVIZABLE_IDIOMS = (
    SEPARABLE_PHRASAL_VERBS
    | SEPARABLE_VERB_IDIOMS
    | {
        "get rid of", "look forward to", "keep an eye on", "take care of",
        "take advantage of", "pay attention to", "make use of", "make fun of",
        "make sense of", "look after", "look into", "look up to", "look down on",
        "deal with", "depend on", "rely on", "account for", "refer to",
        "call for", "call on", "put up with", "find fault with", "keep track of",
        "lose track of", "make an effort", "bring up", "put off",
    }
) - {"grow up", "fall apart", "pass away", "break out", "wake up", "cheer up", "hurry up", "calm down", "slow down", "speed up", "show off"}

# 冠詞の省略/複数化・形容詞挿入を許容する軽動詞イディオム
FLEXIBLE_ARTICLE_IDIOMS = {
    "make an effort", "make a decision", "make a mistake", "make a difference",
    "make a point", "make a choice", "make a promise", "make a plan",
    "keep an eye on", "take a look", "take a break", "take a risk",
    "take a stand", "take a step", "have a look", "have a chance",
    "give a hand", "lend a hand", "get a grip", "catch a glimpse of",
    "play a role", "play a part", "keep a promise", "keep an open mind",
    "draw a conclusion", "reach a conclusion", "reach an agreement",
}

PREP_PHRASE_STARTERS = {
    "in", "on", "at", "by", "for", "with", "under", "out", "from", "to", "as",
    "of", "without", "within", "beyond", "against", "after", "before", "above",
    "below", "between", "through", "up", "off", "over",
}

CHEMICAL_RE = re.compile(r"(?:\b\d+[a-z]?-[a-z]|\b(?:acid|oxide|sulfate|chloride|carbonate|hydroxide|ester|amine|enzyme|protein|syndrome|disease|virus|bacterium|vitamin|chromosome|hormone|receptor|gene|cell|phosphate|nitrate|benzene|methyl|ethyl|sodium|calcium|potassium)\b)", re.I)
DATE_OR_MEASURE_RE = re.compile(r"^(?:\d{1,4}(?:st|nd|rd|th)?\b|\d+\s*(?:minutes?|hours?|days?|weeks?|months?|years?|yards?|meters?|miles?|feet|inches|degrees?|percent)\b)", re.I)

# 英語の主要不規則変化（補助用・lemmatization-en.txt と統合）
SUPPLEMENTAL_IRREGULAR_PAIRS = [
    ("be", "am"), ("be", "is"), ("be", "are"), ("be", "was"), ("be", "were"), ("be", "been"), ("be", "being"),
    ("have", "has"), ("have", "had"), ("have", "having"),
    ("do", "does"), ("do", "did"), ("do", "done"), ("do", "doing"),
    ("go", "goes"), ("go", "went"), ("go", "gone"), ("go", "going"),
    ("take", "took"), ("take", "taken"), ("take", "taking"), ("take", "takes"),
    ("make", "made"), ("make", "making"), ("make", "makes"),
    ("see", "saw"), ("see", "seen"), ("see", "seeing"), ("see", "sees"),
    ("find", "found"), ("find", "finding"), ("find", "finds"),
    ("leave", "left"), ("leave", "leaving"), ("leave", "leaves"),
    ("bring", "brought"), ("bring", "bringing"), ("bring", "brings"),
    ("buy", "bought"), ("catch", "caught"), ("teach", "taught"), ("think", "thought"),
    ("fight", "fought"), ("seek", "sought"), ("put", "putting"), ("put", "puts"),
    ("run", "ran"), ("run", "running"), ("run", "runs"),
    ("give", "gave"), ("give", "given"), ("get", "got"), ("get", "gotten"),
    ("write", "wrote"), ("write", "written"), ("speak", "spoke"), ("speak", "spoken"),
    ("break", "broke"), ("break", "broken"), ("choose", "chose"), ("choose", "chosen"),
    ("good", "better"), ("good", "best"), ("well", "better"), ("well", "best"),
    ("bad", "worse"), ("bad", "worst"), ("badly", "worse"), ("badly", "worst"),
    ("big", "bigger"), ("big", "biggest"), ("far", "farther"), ("far", "farthest"),
    ("far", "further"), ("far", "furthest"), ("little", "less"), ("little", "least"),
    ("many", "more"), ("many", "most"), ("much", "more"), ("much", "most"),
    ("child", "children"), ("man", "men"), ("woman", "women"), ("person", "people"),
    ("foot", "feet"), ("tooth", "teeth"), ("goose", "geese"), ("mouse", "mice"),
    ("ox", "oxen"), ("criterion", "criteria"), ("phenomenon", "phenomena"),
    ("analysis", "analyses"), ("basis", "bases"), ("crisis", "crises"),
    ("diagnosis", "diagnoses"), ("hypothesis", "hypotheses"), ("thesis", "theses"),
    ("index", "indices"), ("matrix", "matrices"), ("appendix", "appendices"),
    ("effort", "efforts"), ("term", "terms"), ("account", "accounts"),
    ("lie", "lay"), ("lie", "lain"), ("lie", "lying"), ("lay", "laid"),
    ("fall", "fell"), ("fall", "fallen"), ("feel", "felt"), ("hold", "held"),
    ("keep", "kept"), ("sleep", "slept"), ("sweep", "swept"), ("weep", "wept"),
    ("mean", "meant"), ("deal", "dealt"), ("build", "built"), ("lend", "lent"),
    ("send", "sent"), ("spend", "spent"), ("bend", "bent"), ("lose", "lost"),
    ("stand", "stood"), ("understand", "understood"), ("withstand", "withstood"),
    ("begin", "began"), ("begin", "begun"), ("drink", "drank"), ("drink", "drunk"),
    ("sing", "sang"), ("sing", "sung"), ("swim", "swam"), ("swim", "swum"),
    ("ring", "rang"), ("ring", "rung"), ("shrink", "shrank"), ("shrink", "shrunk"),
    ("sink", "sank"), ("sink", "sunk"), ("spring", "sprang"), ("spring", "sprung"),
    ("drive", "drove"), ("drive", "driven"), ("ride", "rode"), ("ride", "ridden"),
    ("rise", "rose"), ("rise", "risen"), ("arise", "arose"), ("arise", "arisen"),
    ("eat", "ate"), ("eat", "eaten"), ("beat", "beaten"), ("bite", "bit"), ("bite", "bitten"),
    ("hide", "hid"), ("hide", "hidden"), ("forget", "forgot"), ("forget", "forgotten"),
    ("forgive", "forgave"), ("forgive", "forgiven"), ("freeze", "froze"), ("freeze", "frozen"),
    ("steal", "stole"), ("steal", "stolen"), ("wake", "woke"), ("wake", "woken"),
    ("wear", "wore"), ("wear", "worn"), ("tear", "tore"), ("tear", "torn"),
    ("swear", "swore"), ("swear", "sworn"), ("bear", "bore"), ("bear", "borne"),
    ("grow", "grew"), ("grow", "grown"), ("know", "knew"), ("know", "known"),
    ("throw", "threw"), ("throw", "thrown"), ("blow", "blew"), ("blow", "blown"),
    ("fly", "flew"), ("fly", "flown"), ("draw", "drew"), ("draw", "drawn"),
    ("withdraw", "withdrew"), ("withdraw", "withdrawn"), ("show", "showed"), ("show", "shown"),
    ("sell", "sold"), ("tell", "told"), ("pay", "paid"), ("say", "said"),
    ("hang", "hung"), ("dig", "dug"), ("win", "won"), ("spin", "spun"),
    ("lead", "led"), ("read", "read"), ("meet", "met"), ("feed", "fed"),
    ("shoot", "shot"), ("light", "lit"), ("slide", "slid"), ("strike", "struck"),
    ("stick", "stuck"), ("swing", "swung"), ("cling", "clung"), ("fling", "flung"),
    ("sting", "stung"), ("wring", "wrung"), ("wind", "wound"), ("bind", "bound"),
    ("grind", "ground"), ("hear", "heard"), ("sit", "sat"), ("set", "setting"),
    ("cut", "cutting"), ("hit", "hitting"), ("let", "letting"), ("shut", "shutting"),
    ("hurt", "hurting"), ("cost", "costing"), ("cast", "casting"), ("split", "splitting"),
    ("spread", "spreading"), ("burst", "bursting"), ("quit", "quitting"),
    ("behold", "beheld"), ("forbid", "forbade"), ("forbid", "forbidden"),
    ("slay", "slew"), ("slay", "slain"), ("weave", "wove"), ("weave", "woven"),
    ("come", "came"), ("come", "coming"), ("come", "comes"),
    ("become", "became"), ("become", "becoming"), ("become", "becomes"),
    ("overcome", "overcame"), ("overcome", "overcoming"),
]


def download_if_missing(url: str, dest: Path) -> None:
    if dest.exists() and dest.stat().st_size > 0:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    print(f"Downloading {url} -> {dest}")
    req = urllib.request.Request(url, headers={"User-Agent": "LextractDictBuilder/2.0"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest, "wb") as out:
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            out.write(chunk)


def normalize_headword(s: str) -> str:
    s = s.strip().lower()
    s = s.replace("\u2019", "'").replace("\u2018", "'").replace("\u00a0", " ")
    s = s.replace("_", " ")
    s = re.sub(r"\s+", " ", s)
    return s


def split_ejdict_senses(raw: str) -> list[str]:
    """EJDict の ' / ' 区切りを括弧・山括弧ネストを考慮して分割する。"""
    parts: list[str] = []
    buf: list[str] = []
    depth_paren = depth_book = depth_angle = depth_square = 0
    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch in "(（":
            depth_paren += 1
        elif ch in ")）":
            depth_paren = max(0, depth_paren - 1)
        elif ch == "《":
            depth_book += 1
        elif ch == "》":
            depth_book = max(0, depth_book - 1)
        elif ch == "〈":
            depth_angle += 1
        elif ch == "〉":
            depth_angle = max(0, depth_angle - 1)
        elif ch == "【":
            depth_square += 1
        elif ch == "】":
            depth_square = max(0, depth_square - 1)

        if (
            depth_paren == 0
            and depth_book == 0
            and depth_angle == 0
            and depth_square == 0
            and raw[i : i + 3] == " / "
        ):
            seg = "".join(buf).strip()
            if seg:
                parts.append(seg)
            buf = []
            i += 3
            continue
        buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def parse_ejdict_segment(seg: str) -> tuple[str, str, str, str, str]:
    """(sense_text, pos_label, ipa, usage_note, grammar_pattern)"""
    ipa = ""
    s = seg
    m_ipa = re.search(r"【([^】]+)】", s)
    if m_ipa:
        ipa_candidate = m_ipa.group(1).strip()
        if re.search(r"[a-zæɑɒɔəɛɜɪʊʌθðʃʒŋɡɹɾˈˌː́]", ipa_candidate, re.I):
            ipa = f"/{ipa_candidate}/"
            s = (s[: m_ipa.start()] + s[m_ipa.end() :]).strip()

    tags = re.findall(r"《([^》]+)》", s)
    pos_tags: list[str] = []
    usage_tags: list[str] = []
    grammar_tags: list[str] = []

    leading_text = s
    for t in tags:
        t_clean = t.strip()
        if t_clean in EJDICT_POS_MAP:
            pos_tags.append(EJDICT_POS_MAP[t_clean])
            leading_text = leading_text.replace(f"《{t}》", "", 1)
        elif "+" in t_clean or "『" in t_clean or "〈" in t_clean:
            grammar_tags.append(t_clean.replace("『", "").replace("』", ""))
            leading_text = leading_text.replace(f"《{t}》", "", 1)
        elif t_clean in {"米", "英", "俗", "話", "文", "古", "まれ", "法", "差別表現", "特に米", "特に英", "しばしば", "複数形で", "通例"}:
            usage_tags.append(t_clean)
            leading_text = leading_text.replace(f"《{t}》", "", 1)

    cleaned = re.sub(r"\s+", " ", leading_text).strip()
    cleaned = cleaned.replace("『", "").replace("』", "")
    if not cleaned:
        cleaned = seg.strip()
    return (
        cleaned,
        "・".join(dict.fromkeys(pos_tags)),
        ipa,
        "・".join(dict.fromkeys(usage_tags)),
        "; ".join(dict.fromkeys(grammar_tags)),
    )


class FreeDictHtmlParser(HTMLParser):
    """
    FreeDict+WikDict の StarDict HTML エントリを損失なく構造化抽出する。
    修正点:
    - CJK 拡張漢字 (U+3400..4DBF, U+20000..3134F) を認識
    - 3K / 5W1H / ASMR のような ASCII 外来語・略語訳（英語解説と区別可能な最初の div）も保持
    - <li> 直下に div がない場合のテキストも回収
    """

    def __init__(self) -> None:
        super().__init__()
        self.ipa_list: list[str] = []
        self.pos: str = ""
        self.senses: list[tuple[list[str], str]] = []
        self._in_gray_font = False
        self._in_grammar = False
        self._ol_depth = 0
        self._current_div_text: list[str] = []
        self._div_stack: list[int] = []
        self._root_divs: list[str] = []
        self._top_li_terms: list[str] = []
        self._top_li_gloss: list[str] = []
        self._top_li_raw: list[str] = []
        self._capture_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        attr_map = {k: (v or "") for k, v in attrs}
        if tag == "font":
            if attr_map.get("class") == "grammar":
                self._in_grammar = True
                self._capture_buf = []
            elif attr_map.get("color") == "gray":
                self._in_gray_font = True
                self._capture_buf = []
        elif tag == "ol":
            self._ol_depth += 1
        elif tag == "li" and self._ol_depth == 1:
            self._top_li_terms = []
            self._top_li_gloss = []
            self._top_li_raw = []
        elif tag == "div":
            self._div_stack.append(len(self._div_stack))
            self._current_div_text = []

    def handle_endtag(self, tag: str) -> None:
        if tag == "font":
            text = "".join(self._capture_buf).strip()
            if self._in_grammar:
                if text and not self.pos:
                    self.pos = text.lower()
                self._in_grammar = False
            elif self._in_gray_font:
                if text and len(self.ipa_list) < 3:
                    t = text.strip("[]/ ")
                    if t:
                        self.ipa_list.append(f"/{t}/")
                self._in_gray_font = False
            self._capture_buf = []
        elif tag == "div":
            text = "".join(self._current_div_text).strip()
            if text and not self._in_grammar and not self._in_gray_font:
                if self._ol_depth == 0:
                    if not (text.startswith("/") and text.endswith("/")) and text.lower() != self.pos:
                        self._root_divs.append(text)
                else:
                    if JA_CHAR_RE.search(text):
                        self._top_li_terms.append(text)
                    else:
                        self._top_li_gloss.append(text)
            self._current_div_text = []
            if self._div_stack:
                self._div_stack.pop()
        elif tag == "li" and self._ol_depth == 1:
            if not self._top_li_terms and self._top_li_raw:
                fallback_raw = " ".join(x.strip() for x in self._top_li_raw if x.strip())
                if fallback_raw:
                    self._top_li_terms.append(fallback_raw)
            if self._top_li_terms:
                terms = list(dict.fromkeys(t.strip() for t in self._top_li_terms if t.strip()))
                gloss = " ".join(g.strip() for g in self._top_li_gloss if g.strip())
                self.senses.append((terms, gloss))
            self._top_li_terms = []
            self._top_li_gloss = []
            self._top_li_raw = []
        elif tag == "ol":
            self._ol_depth = max(0, self._ol_depth - 1)

    def handle_data(self, data: str) -> None:
        if self._in_grammar or self._in_gray_font:
            self._capture_buf.append(data)
        elif self._div_stack:
            self._current_div_text.append(data)
        elif self._ol_depth >= 1:
            self._top_li_raw.append(data)

    def finalize(self) -> tuple[str, str, list[tuple[str, str]]]:
        """(pos_ja, ipa, [(sense_ja, english_gloss)])"""
        pos_ja = FREEDICT_POS_MAP.get(self.pos, self.pos)
        ipa = self.ipa_list[0] if self.ipa_list else ""
        results: list[tuple[str, str]] = []
        if self.senses:
            for terms, gloss in self.senses:
                results.append(("、".join(terms), gloss))
        else:
            ja_terms = [t for t in self._root_divs if JA_CHAR_RE.search(t)]
            en_gloss = [t for t in self._root_divs if not JA_CHAR_RE.search(t)]
            if ja_terms:
                results.append(("、".join(dict.fromkeys(ja_terms)), " ".join(en_gloss)))
            elif self._root_divs:
                # 3K / 5W1H / ASMR など日本語訳自体がASCII表記のケースを救済
                first_term = self._root_divs[0].strip()
                rest_gloss = " ".join(t.strip() for t in self._root_divs[1:] if t.strip())
                # 発音記号断片や空文字列は除外
                if first_term and len(first_term) <= 40 and not first_term.startswith("/"):
                    results.append((first_term, rest_gloss))
        return pos_ja, ipa, results


def clean_dict_token(raw_tok: str) -> str:
    t = raw_tok.strip().lower().replace("\u2019", "'")
    t = t.strip(".,;:!?\"()[]{}<>")
    return t


def classify_entry_kind(
    display_hw: str,
    norm_hw: str,
    pos_set: set[str],
    sources_set: set[str],
    meta_tags: set[str] | None = None,
) -> str:
    """
    複数語見出し語を厳格に分類する（実データ由来タグ・品詞・カテゴリを優先）。
    根拠が弱い場合は推測せず multi_word_unknown とする（ただし隣接検索対象には残す）。
    返り値: single_word | phrasal_verb | idiom | fixed_expression | compound | technical_term | proper_noun | multi_word_unknown
    """
    tags = meta_tags or set()
    tokens = [clean_dict_token(t) for t in norm_hw.split(" ") if clean_dict_token(t)]
    if len(tokens) <= 1:
        return "single_word"

    if norm_hw in SEPARABLE_PHRASAL_VERBS:
        return "phrasal_verb"
    if norm_hw in SEPARABLE_VERB_IDIOMS or norm_hw in NON_SEPARABLE_IDIOMS:
        return "idiom"

    # Wiktionary 等の明示的カテゴリ・タグ
    if "wikt_proverb" in tags or "ことわざ" in pos_set:
        return "idiom"
    if "wikt_phrasal_verb" in tags:
        return "phrasal_verb"
    if "wikt_idiom" in tags or "wikt_idiomatic" in tags:
        return "idiom"
    if "wikt_fixed_expr" in tags:
        return "fixed_expression"

    # 固有名詞判定（品詞に固有名詞 or 先頭大文字率）
    orig_words = [w for w in display_hw.replace("_", " ").split() if w]
    cap_ratio = sum(1 for w in orig_words if w[0].isupper()) / max(1, len(orig_words))
    if "固有名詞" in pos_set or (len(orig_words) >= 2 and cap_ratio >= 0.75 and sources_set == {"wnja"}):
        return "proper_noun"
    if DATE_OR_MEASURE_RE.search(norm_hw):
        return "proper_noun"
    if CHEMICAL_RE.search(norm_hw) or "wikt_technical" in tags:
        return "technical_term"

    has_verb_pos = any(p in pos_set for p in ("動詞", "自動詞", "他動詞", "verb"))
    has_idiom_pos = any(p in pos_set for p in ("熟語・表現", "ことわざ", "phrase", "proverb"))
    has_noun_only = bool(pos_set) and all(p in ("名詞", "可算名詞", "不可算名詞", "固有名詞") for p in pos_set)
    first = tokens[0]

    # 2語句動詞判定
    if len(tokens) == 2 and (has_verb_pos or first in VERB_STARTERS) and tokens[1] in (PARTICLES | {"into", "onto", "with", "for", "at", "from", "of"}) and not has_noun_only:
        return "phrasal_verb"

    # 3語句動詞（come up with / look forward to 等）
    if len(tokens) == 3 and (has_verb_pos or first in VERB_STARTERS) and tokens[1] in PARTICLES and tokens[2] in PREPOSITIONS and not has_noun_only:
        return "phrasal_verb"

    # 明示的熟語・表現品詞
    if has_idiom_pos:
        return "idiom"

    # 前置詞句・接続表現（名詞単一タグでない場合）
    if first in PREP_PHRASE_STARTERS and not has_noun_only:
        if any(p in pos_set for p in ("副詞", "前置詞", "接続詞", "熟語・表現", "間投詞")) or len(tokens) >= 3 or bool(sources_set & {"ejdict", "freedict_wikdict", "jawiktionary"}):
            return "fixed_expression"

    # 学習辞書・Wiktionary由来の動詞句
    if has_verb_pos and not has_noun_only and (sources_set & {"ejdict", "freedict_wikdict", "jawiktionary"}):
        return "idiom"

    # 名詞句（複数ソースで名詞として確立 or 明示的名詞のみかつ2〜3語）
    if has_noun_only and len(tokens) <= 4:
        return "compound"

    # WNJAのみの不定・長大表現は推測せず multi_word_unknown に保持（隣接検索は維持）
    if sources_set == {"wnja"} and not has_verb_pos:
        return "compound" if (has_noun_only and len(tokens) <= 3) else "multi_word_unknown"

    if first in VERB_STARTERS and (sources_set & {"ejdict", "freedict_wikdict", "jawiktionary"}):
        return "idiom"

    return "multi_word_unknown"


def extract_idiom_pattern(
    norm_hw: str,
    entry_kind: str,
    pos_set: set[str],
    lemma_lookup: dict[str, set[str]],
) -> dict | None:
    """
    複数語見出し語から構造化検索パターンを生成する。
    - phrasal_verb / idiom / fixed_expression: 厳格な分離可能性・受動態可否・冠詞柔軟性を付与
    - compound / technical_term / proper_noun / multi_word_unknown:
      厳密な隣接完全一致 (is_separable=0, allows_passive=0, max_span=token_count) のみ許可
      これにより専門用語・複合語・ラテン語句の検索網羅性を維持しつつ偽陽性をゼロ化する。
    """
    is_linguistic_idiom = entry_kind in {"phrasal_verb", "idiom", "fixed_expression"}

    cleaned = re.sub(r"\([^)]*\)", "", norm_hw)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    raw_tokens = [clean_dict_token(t) for t in cleaned.split(" ")]
    tokens = [t for t in raw_tokens if t and not re.fullmatch(r"[-–—]+", t)]
    if len(tokens) < 2 or len(tokens) > 14:
        return None

    has_placeholder = any(t in PLACEHOLDERS for t in tokens)
    core_tokens: list[str] = []
    roles: list[str] = []
    for idx, tok in enumerate(tokens):
        if tok in PLACEHOLDERS:
            if tok in REFLEXIVES:
                core_tokens.append("oneself")
                roles.append("slot_refl")
            continue
        core_tokens.append(tok)
        if not is_linguistic_idiom:
            roles.append("noun_inflect" if idx == len(tokens) - 1 else "fixed")
        elif tok in ARTICLES:
            role = "opt_article" if (norm_hw in FLEXIBLE_ARTICLE_IDIOMS or entry_kind == "idiom") else "fixed"
            roles.append(role)
        elif idx == 0 and entry_kind in {"phrasal_verb", "idiom"} and tok in VERB_STARTERS:
            roles.append("verb_inflect")
        elif entry_kind == "idiom" and tok not in PREPOSITIONS and tok not in PARTICLES:
            roles.append("noun_inflect")
        else:
            roles.append("fixed")

    if len(core_tokens) < 2:
        return None

    if not is_linguistic_idiom:
        # 複合語・固有名詞・技術用語・未知複数語は隣接完全一致のみ（分離・受動態・任意挿入を完全禁止）
        skip_anchors = ARTICLES | {"it", "its", "one", "ones", "of", "and", "or", "in", "on", "at", "by", "for", "to"} | PLACEHOLDERS
        anchors = [t for t in core_tokens if t not in skip_anchors] or core_tokens
        return {
            "tokens": core_tokens,
            "roles": roles,
            "anchors": list(dict.fromkeys(anchors)),
            "min_span": len(core_tokens),
            "max_span": len(core_tokens),
            "is_separable": 0,
            "slot_after_index": -1,
            "allows_passive": 0,
            "article_mode": "fixed",
            "pattern_type": entry_kind,
        }

    has_noun_only = bool(pos_set) and all(p in ("名詞", "可算名詞", "不可算名詞", "固有名詞") for p in pos_set)
    first = core_tokens[0]
    first_lemmas = lemma_lookup.get(first, {first})
    is_verb_led = (first in VERB_STARTERS or any(l in VERB_STARTERS for l in first_lemmas)) and not has_noun_only

    # 厳格な分離可能性・受動態可否判定
    is_separable = 0
    slot_after_index = -1
    if norm_hw in NON_SEPARABLE_IDIOMS:
        is_separable = 0
    elif norm_hw in SEPARABLE_PHRASAL_VERBS or norm_hw in SEPARABLE_VERB_IDIOMS:
        is_separable = 1
        slot_after_index = 0
    elif has_placeholder and is_verb_led and len(core_tokens) >= 2:
        is_separable = 1
        seen_core = 0
        for tok in tokens:
            if tok in PLACEHOLDERS:
                slot_after_index = max(0, seen_core - 1)
                break
            seen_core += 1

    allows_passive = 0
    if norm_hw in PASSIVIZABLE_IDIOMS:
        allows_passive = 1
    elif is_separable and is_verb_led and len(core_tokens) <= 4:
        allows_passive = 1

    article_mode = "optional" if norm_hw in FLEXIBLE_ARTICLE_IDIOMS else (
        "optional" if any(r == "opt_article" for r in roles) else "fixed"
    )

    # 長い名詞句挿入にも対応（put the very important board meeting off）
    min_span = len(core_tokens) - (1 if article_mode == "optional" and any(t in ARTICLES for t in core_tokens) else 0)
    min_span = max(2, min_span)
    max_span = len(core_tokens) + (10 if is_separable else (4 if article_mode == "optional" else 1))

    # アンカー語: 6語以下は冠詞以外の全構成語をインデックス（どの構成語長押しでも検出可能）
    skip_anchors = ARTICLES | {"it", "its", "one", "ones"} | PLACEHOLDERS
    if len(core_tokens) <= 6:
        anchors = [t for t in core_tokens if t not in skip_anchors] or core_tokens
    else:
        content = [t for t in core_tokens if t not in STOPWORDS]
        anchors = content if content else core_tokens

    return {
        "tokens": core_tokens,
        "roles": roles,
        "anchors": list(dict.fromkeys(anchors)),
        "min_span": min_span,
        "max_span": max_span,
        "is_separable": is_separable,
        "slot_after_index": slot_after_index,
        "allows_passive": allows_passive,
        "article_mode": article_mode,
        "pattern_type": entry_kind,
    }


def file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(65536)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def copy_license_assets(licenses_dir: Path, asset_licenses_dir: Path) -> None:
    asset_licenses_dir.mkdir(parents=True, exist_ok=True)
    for src in sorted(licenses_dir.iterdir()):
        if src.is_file() and src.suffix.lower() in {".txt", ".md"}:
            (asset_licenses_dir / src.name).write_bytes(src.read_bytes())


def build_database(raw_dir: Path, out_db: Path, meta_out: Path, licenses_dir: Path, asset_licenses_dir: Path) -> dict:
    raw_dir.mkdir(parents=True, exist_ok=True)
    licenses_dir.mkdir(parents=True, exist_ok=True)
    out_db.parent.mkdir(parents=True, exist_ok=True)

    # 1. 未取得データがあればダウンロード
    ejdict_zip = raw_dir / "ejdic-hand-txt.zip"
    ejdict_lic = raw_dir / "ejdict_license.txt"
    freedict_txz = raw_dir / "freedict-eng-jpn.stardict.tar.xz"
    jawikt_gz = raw_dir / "ja-extract.jsonl.gz"
    enwikt_gz = raw_dir / "enwiktionary.jsonl.gz"
    wnja_txz = raw_dir / "wnja-2.1.tar.xz"
    omw_en_txz = raw_dir / "omw-en-2.0.tar.xz"
    ipa_txt = raw_dir / "ipa_en_US.txt"
    ipa_lic = raw_dir / "ipa_dict_license.txt"
    lemma_txt = raw_dir / "lemmatization-en.txt"
    lemma_lic = raw_dir / "lemmatization_license.txt"

    download_if_missing(EJDICT_URL, ejdict_zip)
    download_if_missing(EJDICT_LICENSE_URL, ejdict_lic)
    download_if_missing(FREEDICT_URL, freedict_txz)
    download_if_missing(JAWIKT_URL, jawikt_gz)
    download_if_missing(ENWIKT_URL, enwikt_gz)
    download_if_missing(WNJA_V21_URL, wnja_txz)
    download_if_missing(OMW_EN_V20_URL, omw_en_txz)
    download_if_missing(IPA_URL, ipa_txt)
    download_if_missing(IPA_LICENSE_URL, ipa_lic)
    download_if_missing(LEMMA_URL, lemma_txt)
    download_if_missing(LEMMA_LICENSE_URL, lemma_lic)

    # ライセンス文書をプロジェクト内に保存
    (licenses_dir / "EJDICT_CC0_LICENSE.txt").write_bytes(ejdict_lic.read_bytes())
    (licenses_dir / "JAWIKTIONARY_CC_BY_SA_LICENSE.txt").write_text(JAWIKT_LICENSE_TEXT, encoding="utf-8")
    (licenses_dir / "ENWIKTIONARY_CC_BY_SA_LICENSE.txt").write_text(ENWIKT_LICENSE_TEXT, encoding="utf-8")
    (licenses_dir / "IPA_DICT_MIT_LICENSE.txt").write_bytes(ipa_lic.read_bytes())
    (licenses_dir / "LEMMATIZATION_ODBL_LICENSE.txt").write_bytes(lemma_lic.read_bytes())

    # 変換ファネル統計（サイレントドロップを完全排除）
    funnel: dict[str, dict] = {
        "ejdict": {"rawLines": 0, "droppedNoTab": 0, "droppedEmptyBody": 0, "droppedEmptyAlias": 0, "parsedRows": 0, "dedupedSenses": 0},
        "freedict_wikdict": {"ifoWordcount": 0, "rawIdxEntries": 0, "duplicateNormalized": 0, "droppedEmptyNorm": 0, "droppedParseError": 0, "droppedNoSenses": 0, "keptRawRows": 0, "dedupedSenses": 0},
        "jawiktionary": {"rawLines": 0, "skippedNonEn": 0, "enEntries": 0, "droppedEmptyNorm": 0, "droppedNoSenses": 0, "skippedFormOfSenses": 0, "skippedJaRedirectSenses": 0, "capturedRedirectLinks": 0, "retainedUnresolvedRedirectEntries": 0, "embeddedSynPhrasesAdded": 0, "keptEntries": 0, "dedupedSenses": 0, "inflectionFormsAdded": 0, "ipaCaptured": 0},
        "enwiktionary": {"rawLines": 0, "withJaTranslations": 0, "droppedEmptyNorm": 0, "keptEntries": 0, "dedupedSenses": 0, "multiWordEntries": 0, "inflectionFormsAdded": 0, "variantLinksCaptured": 0, "ipaCaptured": 0},
        "wnja": {"omwSynsets": 0, "omwEngSenseLinks": 0, "wnjaSynsetsWithJa": 0, "iliMatchedSynsets": 0, "rawEngSenseLinks": 0, "droppedNoJapaneseSynset": 0, "droppedEmptyNorm": 0, "parsedLinks": 0, "dedupedSenses": 0, "jaDefinitions": 0, "jaExamples": 0},
        "ipa_dict": {"rawLines": 0, "uniqueHeadwords": 0},
        "lemmatization_en": {"rawLines": 0, "droppedMalformed": 0, "droppedSelfOrDigit": 0, "keptPairs": 0, "supplementalAdded": 0, "wiktionaryAdded": 0},
    }

    # 2. IPA辞書をロード
    print("Loading IPA-dict (en_US)...")
    ipa_map: dict[str, str] = {}
    with open(ipa_txt, "r", encoding="utf-8") as f:
        for line in f:
            funnel["ipa_dict"]["rawLines"] += 1
            parts = line.rstrip("\r\n").split("\t")
            if len(parts) >= 2:
                w = normalize_headword(parts[0])
                ipa = parts[1].split(",")[0].strip()
                if w and ipa and w not in ipa_map:
                    ipa_map[w] = ipa
    funnel["ipa_dict"]["uniqueHeadwords"] = len(ipa_map)

    # 3. 活用形→原形辞書をロード
    print("Loading lemmatization-en.txt...")
    inflection_pairs: dict[tuple[str, str], str] = {}
    lemma_lookup: dict[str, set[str]] = defaultdict(set)
    with open(lemma_txt, "r", encoding="utf-8-sig") as f:
        for line in f:
            funnel["lemmatization_en"]["rawLines"] += 1
            parts = line.strip().split("\t")
            if len(parts) != 2:
                funnel["lemmatization_en"]["droppedMalformed"] += 1
                continue
            lemma = normalize_headword(parts[0])
            form = normalize_headword(parts[1])
            if not lemma or not form or lemma == form or lemma.isdigit():
                funnel["lemmatization_en"]["droppedSelfOrDigit"] += 1
                continue
            inflection_pairs[(form, lemma)] = "lemmatization_en"
            lemma_lookup[form].add(lemma)
    funnel["lemmatization_en"]["keptPairs"] = len(inflection_pairs)

    supp_added = 0
    for lemma, form in SUPPLEMENTAL_IRREGULAR_PAIRS:
        l_n = normalize_headword(lemma)
        f_n = normalize_headword(form)
        if l_n != f_n and (f_n, l_n) not in inflection_pairs:
            inflection_pairs[(f_n, l_n)] = "supplemental_irregular"
            lemma_lookup[f_n].add(l_n)
            supp_added += 1
    funnel["lemmatization_en"]["supplementalAdded"] = supp_added

    # 4. SQLite DB初期化（Schema v2: entry_kind + 構造化熟語スロット対応）
    tmp_db = out_db.with_suffix(".db.tmp")
    if tmp_db.exists():
        tmp_db.unlink()

    con = sqlite3.connect(str(tmp_db))
    con.execute("PRAGMA journal_mode=OFF")
    con.execute("PRAGMA synchronous=OFF")
    con.execute("PRAGMA page_size=4096")
    cur = con.cursor()

    cur.executescript("""
    CREATE TABLE dict_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE dictionary_sources (
        source_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL,
        license_name TEXT NOT NULL,
        source_url TEXT NOT NULL,
        fetched_date TEXT NOT NULL,
        data_nature TEXT NOT NULL,
        display_order INTEGER NOT NULL,
        entry_count INTEGER NOT NULL DEFAULT 0,
        idiom_count INTEGER NOT NULL DEFAULT 0,
        sense_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE dictionary_entries (
        entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
        headword TEXT NOT NULL,
        normalized_headword TEXT NOT NULL UNIQUE,
        ipa TEXT NOT NULL DEFAULT '',
        primary_pos TEXT NOT NULL DEFAULT '',
        is_idiom INTEGER NOT NULL DEFAULT 0,
        word_count INTEGER NOT NULL DEFAULT 1,
        entry_kind TEXT NOT NULL DEFAULT 'single_word'
    );

    CREATE TABLE dictionary_senses (
        sense_id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id INTEGER NOT NULL,
        source_id TEXT NOT NULL,
        source_order INTEGER NOT NULL,
        sense_order INTEGER NOT NULL,
        pos TEXT NOT NULL DEFAULT '',
        sense_text TEXT NOT NULL,
        usage_note TEXT NOT NULL DEFAULT '',
        grammar_pattern TEXT NOT NULL DEFAULT '',
        example_en TEXT NOT NULL DEFAULT '',
        example_ja TEXT NOT NULL DEFAULT '',
        original_ref TEXT NOT NULL DEFAULT '',
        FOREIGN KEY(entry_id) REFERENCES dictionary_entries(entry_id)
    );

    CREATE TABLE inflections (
        inflected_form TEXT NOT NULL,
        lemma TEXT NOT NULL,
        source_id TEXT NOT NULL,
        PRIMARY KEY(inflected_form, lemma)
    );

    CREATE TABLE variants (
        variant_form TEXT NOT NULL,
        target_headword TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        original_gloss TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(variant_form, target_headword, relation_type, source_id)
    );

    CREATE TABLE idiom_patterns (
        pattern_id INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id INTEGER NOT NULL,
        headword TEXT NOT NULL,
        normalized_headword TEXT NOT NULL,
        tokens_json TEXT NOT NULL,
        token_roles_json TEXT NOT NULL DEFAULT '[]',
        token_count INTEGER NOT NULL,
        min_span INTEGER NOT NULL,
        max_span INTEGER NOT NULL,
        is_separable INTEGER NOT NULL DEFAULT 0,
        slot_after_index INTEGER NOT NULL DEFAULT -1,
        allows_passive INTEGER NOT NULL DEFAULT 0,
        article_mode TEXT NOT NULL DEFAULT 'fixed',
        pattern_type TEXT NOT NULL DEFAULT 'idiom',
        FOREIGN KEY(entry_id) REFERENCES dictionary_entries(entry_id)
    );

    CREATE TABLE idiom_token_index (
        anchor_token TEXT NOT NULL,
        pattern_id INTEGER NOT NULL,
        FOREIGN KEY(pattern_id) REFERENCES idiom_patterns(pattern_id)
    );
    """)

    today = datetime.date.today().isoformat()

    entry_id_map: dict[str, int] = {}
    entry_display_map: dict[str, str] = {}
    entry_ipa_map: dict[str, str] = {}
    entry_pos_map: dict[str, str] = {}
    entry_all_pos_map: dict[str, set[str]] = defaultdict(set)
    entry_sources_map: dict[str, set[str]] = defaultdict(set)
    entry_meta_tags_map: dict[str, set[str]] = defaultdict(set)
    seen_senses: set[tuple[int, str, str, str]] = set()
    next_entry_id = 1
    pending_senses: list[tuple[int, str, int, int, str, str, str, str, str, str, str]] = []
    # Separate variant/cross-reference index (never blindly mixed into inflections.json)
    variant_rows: dict[tuple[str, str, str, str], str] = {}
    # Deferred JAWiktionary redirect-only entries: retain original gloss if NO target resolves
    deferred_jawikt_redirects: dict[str, dict] = {}
    # ENWiktionary alt_of/form_of candidates (filtered to targets present in dictionary_entries)
    pending_enwikt_variants: list[tuple[str, str, str, str]] = []
    # Explicit source-paired embedded synonym phrases (e.g. JAWiktionary 同義句:...)
    pending_embedded_phrases: list[tuple[str, str, str, str, str]] = []

    def add_variant(variant_form: str, target_hw: str, relation_type: str, source_id: str, original_gloss: str = "") -> None:
        vf = normalize_headword(variant_form)
        tf = normalize_headword(target_hw)
        if not vf or not tf or vf == tf:
            return
        key = (vf, tf, relation_type, source_id)
        if key not in variant_rows or (not variant_rows[key] and original_gloss):
            variant_rows[key] = original_gloss.strip()[:160]

    def get_or_create_entry(display_hw: str, norm_hw: str, source_id: str, ipa: str = "", pos: str = "") -> int:
        nonlocal next_entry_id
        eid = entry_id_map.get(norm_hw)
        if eid is None:
            eid = next_entry_id
            next_entry_id += 1
            entry_id_map[norm_hw] = eid
            entry_display_map[norm_hw] = display_hw
            entry_ipa_map[norm_hw] = ipa or ipa_map.get(norm_hw, "")
            entry_pos_map[norm_hw] = pos
        else:
            if not entry_ipa_map[norm_hw] and ipa:
                entry_ipa_map[norm_hw] = ipa
            if not entry_pos_map[norm_hw] and pos:
                entry_pos_map[norm_hw] = pos
        if pos:
            for p_part in pos.split("・"):
                p_clean = p_part.strip()
                if p_clean:
                    entry_all_pos_map[norm_hw].add(p_clean)
        entry_sources_map[norm_hw].add(source_id)
        return eid

    def add_sense(
        eid: int,
        source_id: str,
        sense_order: int,
        pos: str,
        sense_text: str,
        usage_note: str = "",
        grammar_pattern: str = "",
        example_en: str = "",
        example_ja: str = "",
        original_ref: str = "",
    ) -> bool:
        st = sense_text.strip()
        if not st:
            return False
        dedup_key = (eid, source_id, pos.strip(), st)
        if dedup_key in seen_senses:
            funnel[source_id]["dedupedSenses"] += 1
            return False
        seen_senses.add(dedup_key)
        pending_senses.append((
            eid,
            source_id,
            SOURCE_ORDER[source_id],
            sense_order,
            pos.strip(),
            st,
            usage_note.strip(),
            grammar_pattern.strip(),
            example_en.strip(),
            example_ja.strip(),
            original_ref.strip(),
        ))
        return True

    source_stats = {
        "ejdict": {"entries": set(), "idioms": set(), "senses": 0},
        "freedict_wikdict": {"entries": set(), "idioms": set(), "senses": 0},
        "jawiktionary": {"entries": set(), "idioms": set(), "senses": 0},
        "enwiktionary": {"entries": set(), "idioms": set(), "senses": 0},
        "wnja": {"entries": set(), "idioms": set(), "senses": 0},
    }

    # --- Source 1: EJDict-hand v2.1.0 ---
    print("Parsing EJDict-hand v2.1.0...")
    with zipfile.ZipFile(ejdict_zip) as zf:
        raw_text = zf.read("ejdict-hand-utf8.txt").decode("utf-8")
    for line_no, line in enumerate(raw_text.splitlines(), 1):
        funnel["ejdict"]["rawLines"] += 1
        if "\t" not in line:
            funnel["ejdict"]["droppedNoTab"] += 1
            continue
        hw_part, body = line.split("\t", 1)
        body = body.strip()
        if not body:
            funnel["ejdict"]["droppedEmptyBody"] += 1
            continue
        aliases = [a.strip() for a in hw_part.split(",") if a.strip()]
        if not aliases:
            funnel["ejdict"]["droppedEmptyAlias"] += 1
            continue
        funnel["ejdict"]["parsedRows"] += 1
        raw_segments = split_ejdict_senses(body)
        parsed_segments = [parse_ejdict_segment(seg) for seg in raw_segments]
        first_ipa = next((p[2] for p in parsed_segments if p[2]), "")
        first_pos = next((p[1] for p in parsed_segments if p[1]), "")

        for alias in aliases:
            norm = normalize_headword(alias)
            if not norm:
                continue
            eid = get_or_create_entry(alias, norm, "ejdict", first_ipa, first_pos)
            source_stats["ejdict"]["entries"].add(norm)
            if " " in norm:
                source_stats["ejdict"]["idioms"].add(norm)
            order = 1
            for s_text, s_pos, _s_ipa, s_usage, s_grammar in parsed_segments:
                if add_sense(
                    eid, "ejdict", order, s_pos, s_text,
                    usage_note=s_usage, grammar_pattern=s_grammar, original_ref=f"line:{line_no}",
                ):
                    source_stats["ejdict"]["senses"] += 1
                    order += 1

    # --- Source 2: FreeDict + WikDict eng-jpn 2026.12.07 ---
    print("Parsing FreeDict + WikDict eng-jpn 2026.12.07...")
    freedict_copying = b""
    with tarfile.open(freedict_txz, "r:xz") as tf:
        ifo_text = tf.extractfile("eng-jpn/eng-jpn.ifo").read().decode("utf-8", "replace")
        m_wc = re.search(r"wordcount=(\d+)", ifo_text)
        if m_wc:
            funnel["freedict_wikdict"]["ifoWordcount"] = int(m_wc.group(1))
        idx_bytes = gzip.decompress(tf.extractfile("eng-jpn/eng-jpn.idx.gz").read())
        dict_bytes = tf.extractfile("eng-jpn/eng-jpn.dict").read()
        try:
            freedict_copying = tf.extractfile("eng-jpn/COPYING").read()
        except Exception as exc:
            print(f"Warning: could not read FreeDict COPYING: {exc}")
    if freedict_copying:
        (licenses_dir / "FREEDICT_WIKDICT_COPYING.txt").write_bytes(freedict_copying)

    pos = 0
    fd_order_counter: dict[str, int] = defaultdict(int)
    seen_fd_norm: set[str] = set()
    idx_len = len(idx_bytes)
    while pos < idx_len:
        end = idx_bytes.index(b"\x00", pos)
        word = idx_bytes[pos:end].decode("utf-8", "replace").strip()
        offset, size = struct.unpack(">II", idx_bytes[end + 1 : end + 9])
        pos = end + 9
        funnel["freedict_wikdict"]["rawIdxEntries"] += 1
        norm = normalize_headword(word)
        if not norm:
            funnel["freedict_wikdict"]["droppedEmptyNorm"] += 1
            continue
        if norm in seen_fd_norm:
            funnel["freedict_wikdict"]["duplicateNormalized"] += 1
        seen_fd_norm.add(norm)
        html_raw = dict_bytes[offset : offset + size].decode("utf-8", "replace")
        parser = FreeDictHtmlParser()
        try:
            parser.feed(html_raw)
            parser.close()
        except Exception as exc:
            funnel["freedict_wikdict"]["droppedParseError"] += 1
            print(f"FreeDict parse error for {word!r}: {exc}")
            continue
        pos_ja, ipa, senses = parser.finalize()
        if not senses:
            funnel["freedict_wikdict"]["droppedNoSenses"] += 1
            continue
        funnel["freedict_wikdict"]["keptRawRows"] += 1
        eid = get_or_create_entry(word, norm, "freedict_wikdict", ipa, pos_ja)
        source_stats["freedict_wikdict"]["entries"].add(norm)
        if " " in norm:
            source_stats["freedict_wikdict"]["idioms"].add(norm)
        for s_text, en_gloss in senses:
            fd_order_counter[norm] += 1
            s_text = html.unescape(s_text)
            en_gloss = html.unescape(en_gloss)
            if add_sense(
                eid, "freedict_wikdict", fd_order_counter[norm], pos_ja, s_text,
                usage_note=en_gloss, original_ref=f"offset:{offset}",
            ):
                source_stats["freedict_wikdict"]["senses"] += 1

    # --- Source 3: Japanese Wiktionary (Kaikki.org / Wiktextract, CC BY-SA 4.0) ---
    print("Parsing Japanese Wiktionary (ja-extract.jsonl.gz)...")
    jawikt_order_counter: dict[str, int] = defaultdict(int)
    TECH_CAT_KEYWORDS = ("数学", "化学", "物理学", "生物学", "医学", "情報技術", "コンピュータ", "工学", "経済学", "法学", "言語学", "天文学", "地質学", "薬学", "解剖学", "生理学", "植物学", "動物学")
    with gzip.open(jawikt_gz, "rt", encoding="utf-8") as jf:
        for line in jf:
            funnel["jawiktionary"]["rawLines"] += 1
            if '"lang_code": "en"' not in line and '"lang_code":"en"' not in line:
                funnel["jawiktionary"]["skippedNonEn"] += 1
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if obj.get("lang_code") != "en":
                funnel["jawiktionary"]["skippedNonEn"] += 1
                continue
            funnel["jawiktionary"]["enEntries"] += 1
            word = (obj.get("word") or "").strip()
            norm = normalize_headword(word)
            if not norm:
                funnel["jawiktionary"]["droppedEmptyNorm"] += 1
                continue

            raw_pos = (obj.get("pos") or "").strip().lower()
            pos_ja = JAWIKT_POS_MAP.get(raw_pos, raw_pos)
            entry_tags = set(obj.get("tags") or [])
            cats = obj.get("categories") or []

            # Harvest genuine single-word morphological inflections from Wiktionary `forms`
            if " " not in norm and re.fullmatch(r"[a-z]+(?:-[a-z]+)?", norm):
                for fm in obj.get("forms") or []:
                    ftags = set(fm.get("tags") or [])
                    form_str = normalize_headword(fm.get("form") or "")
                    if not form_str or form_str == norm or " " in form_str:
                        continue
                    if not re.fullmatch(r"[a-z]+(?:-[a-z]+)?", form_str):
                        continue
                    if any(req.issubset(ftags) for req in JAWIKT_INFLECTION_TAG_SETS):
                        if (form_str, norm) not in inflection_pairs:
                            inflection_pairs[(form_str, norm)] = "jawiktionary"
                            lemma_lookup[form_str].add(norm)
                            funnel["jawiktionary"]["inflectionFormsAdded"] += 1
                            funnel["lemmatization_en"]["wiktionaryAdded"] += 1

            # Extract IPA
            ipa = ""
            for snd in obj.get("sounds") or []:
                cand = (snd.get("ipa") or "").strip()
                if cand:
                    ipa = cand if (cand.startswith("/") or cand.startswith("[")) else f"/{cand}/"
                    funnel["jawiktionary"]["ipaCaptured"] += 1
                    break

            # Extract senses (capture & classify form-of/redirect links instead of silently dropping)
            collected_senses: list[tuple[str, str, str, str]] = []
            entry_redirect_links: list[tuple[str, str, str]] = []  # (target_norm, relation_type, original_gloss)
            for s_obj in obj.get("senses") or []:
                stags = set(s_obj.get("tags") or [])
                glosses = [g.strip() for g in (s_obj.get("glosses") or []) if g and g.strip()]
                sense_text = " / ".join(dict.fromkeys(glosses)) if glosses else ""
                m_redir = JAWIKT_REDIRECT_ONLY_RE.fullmatch(sense_text) if sense_text else None
                form_of_list = s_obj.get("form_of") or []
                alt_of_list = s_obj.get("alt_of") or []

                if form_of_list or alt_of_list or "form-of" in stags or m_redir:
                    extracted_any = False
                    if m_redir:
                        target_norm = normalize_headword(m_redir.group(1))
                        rel = classify_ja_redirect_relation(m_redir.group(2), norm, target_norm, stags | entry_tags)
                        if target_norm and target_norm != norm:
                            entry_redirect_links.append((target_norm, rel, sense_text))
                            extracted_any = True
                            funnel["jawiktionary"]["capturedRedirectLinks"] += 1
                            if rel == "inflection" and " " not in norm and " " not in target_norm and re.fullmatch(r"[a-z]+(?:-[a-z]+)?", norm) and re.fullmatch(r"[a-z]+(?:-[a-z]+)?", target_norm):
                                if (norm, target_norm) not in inflection_pairs:
                                    inflection_pairs[(norm, target_norm)] = "jawiktionary"
                                    lemma_lookup[norm].add(target_norm)
                                    funnel["jawiktionary"]["inflectionFormsAdded"] += 1
                                    funnel["lemmatization_en"]["wiktionaryAdded"] += 1
                    for fitem in form_of_list:
                        tgt = normalize_headword((fitem.get("word") if isinstance(fitem, dict) else str(fitem)) or "")
                        if tgt and tgt != norm:
                            rel = classify_ja_redirect_relation(sense_text, norm, tgt, stags | entry_tags)
                            entry_redirect_links.append((tgt, rel, sense_text))
                            extracted_any = True
                            funnel["jawiktionary"]["capturedRedirectLinks"] += 1
                            if rel == "inflection" and " " not in norm and " " not in tgt and re.fullmatch(r"[a-z]+(?:-[a-z]+)?", norm) and re.fullmatch(r"[a-z]+(?:-[a-z]+)?", tgt):
                                if (norm, tgt) not in inflection_pairs:
                                    inflection_pairs[(norm, tgt)] = "jawiktionary"
                                    lemma_lookup[norm].add(tgt)
                                    funnel["jawiktionary"]["inflectionFormsAdded"] += 1
                                    funnel["lemmatization_en"]["wiktionaryAdded"] += 1
                    for aitem in alt_of_list:
                        tgt = normalize_headword((aitem.get("word") if isinstance(aitem, dict) else str(aitem)) or "")
                        if tgt and tgt != norm:
                            rel = "spelling_variant" if (" " not in norm and " " not in tgt) else "multi_word_variant"
                            entry_redirect_links.append((tgt, rel, sense_text))
                            extracted_any = True
                            funnel["jawiktionary"]["capturedRedirectLinks"] += 1

                    if extracted_any:
                        if form_of_list or "form-of" in stags:
                            funnel["jawiktionary"]["skippedFormOfSenses"] += 1
                        else:
                            funnel["jawiktionary"]["skippedJaRedirectSenses"] += 1
                        continue
                    # If no target could be extracted from a form-of/redirect sense, keep it as a normal sense
                    if not sense_text:
                        funnel["jawiktionary"]["skippedFormOfSenses"] += 1
                        continue

                if not sense_text:
                    continue
                ex_en = ""
                ex_ja = ""
                for ex in s_obj.get("examples") or []:
                    tx = (ex.get("text") or "").strip()
                    tr = (ex.get("translation") or "").strip()
                    if tx:
                        m_syn = JAWIKT_EXPLICIT_SYN_PHRASE_RE.fullmatch(tx)
                        if m_syn and sense_text and JA_CHAR_RE.search(sense_text):
                            phrase = m_syn.group(1).strip()
                            phrase_norm = normalize_headword(phrase)
                            if " " in phrase_norm and phrase_norm != norm:
                                pending_embedded_phrases.append((phrase, phrase_norm, pos_ja, sense_text, f"embedded:syn_of:{norm}"))
                        if not ex_en:
                            ex_en = tx
                            ex_ja = tr
                usage_parts: list[str] = []
                if "idiomatic" in stags or "idiomatic" in entry_tags:
                    usage_parts.append("成句")
                if "transitive" in stags:
                    usage_parts.append("他")
                if "intransitive" in stags:
                    usage_parts.append("自")
                collected_senses.append((sense_text, "・".join(usage_parts), ex_en, ex_ja))

            for tgt_norm, rel_type, orig_gloss in entry_redirect_links:
                add_variant(norm, tgt_norm, rel_type, "jawiktionary", orig_gloss)

            if not collected_senses:
                if entry_redirect_links:
                    rec = deferred_jawikt_redirects.setdefault(norm, {
                        "word": word,
                        "ipa": ipa,
                        "pos_ja": pos_ja,
                        "senses": [],
                        "targets": set(),
                    })
                    if not rec["ipa"] and ipa:
                        rec["ipa"] = ipa
                    if not rec["pos_ja"] and pos_ja:
                        rec["pos_ja"] = pos_ja
                    for tgt_norm, rel_type, orig_gloss in entry_redirect_links:
                        rec["targets"].add(tgt_norm)
                        s_tup = (pos_ja, orig_gloss or f"{tgt_norm}の参照形")
                        if s_tup not in rec["senses"]:
                            rec["senses"].append(s_tup)
                funnel["jawiktionary"]["droppedNoSenses"] += 1
                continue

            # Record real linguistic metadata tags for entry_kind classification
            if "idiomatic" in entry_tags:
                entry_meta_tags_map[norm].add("wikt_idiomatic")
            for cat in cats:
                if "英語 成句 動詞句" in cat or "英語_成句_動詞句" in cat:
                    entry_meta_tags_map[norm].add("wikt_phrasal_verb")
                elif "英語 成句 副詞句" in cat or "英語_成句_副詞句" in cat or "英語 成句 形容詞句" in cat or "英語_成句_形容詞句" in cat:
                    entry_meta_tags_map[norm].add("wikt_fixed_expr")
                elif "英語 成句" in cat or "英語_成句" in cat:
                    entry_meta_tags_map[norm].add("wikt_idiom")
                elif "ことわざ" in cat:
                    entry_meta_tags_map[norm].add("wikt_proverb")
                elif any(kw in cat for kw in TECH_CAT_KEYWORDS):
                    entry_meta_tags_map[norm].add("wikt_technical")

            funnel["jawiktionary"]["keptEntries"] += 1
            eid = get_or_create_entry(word, norm, "jawiktionary", ipa, pos_ja)
            source_stats["jawiktionary"]["entries"].add(norm)
            if " " in norm:
                source_stats["jawiktionary"]["idioms"].add(norm)
            for s_text, u_note, ex_en, ex_ja in collected_senses:
                jawikt_order_counter[norm] += 1
                if add_sense(
                    eid, "jawiktionary", jawikt_order_counter[norm], pos_ja, s_text,
                    usage_note=u_note, example_en=ex_en, example_ja=ex_ja,
                ):
                    source_stats["jawiktionary"]["senses"] += 1

    # --- Source 4: English Wiktionary Japanese Translations (Kaikki.org / Wiktextract, CC BY-SA 4.0) ---
    print("Parsing English Wiktionary (Japanese translations subset)...")
    enwikt_order_counter: dict[str, int] = defaultdict(int)
    enwikt_multi_seen: set[str] = set()
    with gzip.open(enwikt_gz, "rt", encoding="utf-8") as ef:
        for line in ef:
            funnel["enwiktionary"]["rawLines"] += 1
            has_ja_hint = ('"Japanese"' in line or '"lang_code": "ja"' in line or '"code": "ja"' in line)
            has_redir_hint = ('"alt_of"' in line or '"form_of"' in line)
            # Fast pre-filter before full JSON parse (cuts parse time ~10x)
            if not has_ja_hint and not has_redir_hint:
                continue
            try:
                obj = json.loads(line)
            except Exception:
                continue
            if obj.get("lang_code") and obj.get("lang_code") != "en":
                continue

            word = (obj.get("word") or "").strip()
            norm = normalize_headword(word)
            if not norm:
                funnel["enwiktionary"]["droppedEmptyNorm"] += 1
                continue

            all_trs = list(obj.get("translations") or [])
            for s_obj in obj.get("senses") or []:
                all_trs.extend(s_obj.get("translations") or [])

            ja_grouped: dict[str, list[str]] = defaultdict(list)
            for tr in all_trs:
                if tr.get("lang_code") == "ja" or tr.get("code") == "ja" or tr.get("lang") == "Japanese":
                    jw = (tr.get("word") or "").strip()
                    if not jw:
                        continue
                    gloss_ctx = (tr.get("sense") or tr.get("english") or tr.get("translation") or "").strip()
                    if jw not in ja_grouped[gloss_ctx]:
                        ja_grouped[gloss_ctx].append(jw)

            entry_tags = set(obj.get("tags") or [])
            # Capture English Wiktionary alt_of/form_of cross-references for spelling/US-UK/contraction/abbr variants
            if has_redir_hint:
                for s_obj in obj.get("senses") or []:
                    stags = set(s_obj.get("tags") or []) | entry_tags
                    gloss_raw = " / ".join(g.strip() for g in (s_obj.get("glosses") or []) if g and g.strip())
                    for field_name in ("alt_of", "form_of"):
                        for item in s_obj.get(field_name) or []:
                            tgt = normalize_headword((item.get("word") if isinstance(item, dict) else str(item)) or "")
                            if not tgt or tgt == norm or len(tgt) > 80:
                                continue
                            rel = classify_enwikt_redirect_relation(field_name, norm, tgt, stags)
                            # Keep non-inflection variants plus multi-word inflections in variants.json
                            if rel != "inflection" or " " in norm or " " in tgt:
                                pending_enwikt_variants.append((norm, tgt, rel, gloss_raw[:120]))

            if not ja_grouped:
                continue
            funnel["enwiktionary"]["withJaTranslations"] += 1

            raw_pos = (obj.get("pos") or "").strip().lower()
            pos_ja = JAWIKT_POS_MAP.get(raw_pos, raw_pos)
            entry_tags = set(obj.get("tags") or [])
            cats = obj.get("categories") or []

            # Harvest single-word morphological inflections from English Wiktionary forms
            if " " not in norm and re.fullmatch(r"[a-z]+(?:-[a-z]+)?", norm):
                for fm in obj.get("forms") or []:
                    ftags = set(fm.get("tags") or [])
                    form_str = normalize_headword(fm.get("form") or "")
                    if not form_str or form_str == norm or " " in form_str:
                        continue
                    if not re.fullmatch(r"[a-z]+(?:-[a-z]+)?", form_str):
                        continue
                    if any(req.issubset(ftags) for req in JAWIKT_INFLECTION_TAG_SETS):
                        if (form_str, norm) not in inflection_pairs:
                            inflection_pairs[(form_str, norm)] = "enwiktionary"
                            lemma_lookup[form_str].add(norm)
                            funnel["enwiktionary"]["inflectionFormsAdded"] += 1
                            funnel["lemmatization_en"]["wiktionaryAdded"] += 1

            ipa = ""
            for snd in obj.get("sounds") or []:
                cand = (snd.get("ipa") or "").strip()
                if cand:
                    ipa = cand if (cand.startswith("/") or cand.startswith("[")) else f"/{cand}/"
                    funnel["enwiktionary"]["ipaCaptured"] += 1
                    break

            if "idiomatic" in entry_tags:
                entry_meta_tags_map[norm].add("wikt_idiomatic")
            for cat in cats:
                c_name = cat if isinstance(cat, str) else (cat.get("name") or "" if isinstance(cat, dict) else "")
                c_low = c_name.lower()
                if "english phrasal verbs" in c_low:
                    entry_meta_tags_map[norm].add("wikt_phrasal_verb")
                elif "english idioms" in c_low:
                    entry_meta_tags_map[norm].add("wikt_idiom")
                elif "english proverbs" in c_low:
                    entry_meta_tags_map[norm].add("wikt_proverb")
                elif "english phrases" in c_low or "english prepositional phrases" in c_low:
                    entry_meta_tags_map[norm].add("wikt_fixed_expr")

            funnel["enwiktionary"]["keptEntries"] += 1
            eid = get_or_create_entry(word, norm, "enwiktionary", ipa, pos_ja)
            source_stats["enwiktionary"]["entries"].add(norm)
            if " " in norm:
                source_stats["enwiktionary"]["idioms"].add(norm)
                if norm not in enwikt_multi_seen:
                    enwikt_multi_seen.add(norm)
                    funnel["enwiktionary"]["multiWordEntries"] += 1

            for gloss_ctx, ja_words in ja_grouped.items():
                enwikt_order_counter[norm] += 1
                s_text = "、".join(ja_words)
                if add_sense(
                    eid, "enwiktionary", enwikt_order_counter[norm], pos_ja, s_text,
                    usage_note=gloss_ctx[:240] if gloss_ctx else "",
                ):
                    source_stats["enwiktionary"]["senses"] += 1

    # --- Source 5: Japanese WordNet v2.1 + OMW English WordNet 2.0 (exact ILI match) ---
    print("Parsing WNJA v2.1 + OMW-en 2.0 (exact ILI match)...")
    omw_synset_ili: dict[str, str] = {}
    omw_synset_en_ex: dict[str, str] = {}
    omw_entry_senses: list[tuple[str, str, str, int]] = []  # (written_form, pos, synset_id, sense_n)

    with tarfile.open(omw_en_txz, "r:xz") as tf:
        omw_lic = tf.extractfile("omw-en/LICENSE")
        if omw_lic:
            (licenses_dir / "PRINCETON_WORDNET_LICENSE.txt").write_bytes(omw_lic.read())
        fobj = tf.extractfile("omw-en/omw-en.xml")
        for _ev, elem in ET.iterparse(fobj, events=("end",)):
            tag = elem.tag
            if tag == "LexicalEntry":
                lemma_el = elem.find("Lemma")
                if lemma_el is not None:
                    wf = (lemma_el.get("writtenForm") or "").strip()
                    pos = (lemma_el.get("partOfSpeech") or "").strip()
                    if wf:
                        for s_el in elem.findall("Sense"):
                            sid = s_el.get("synset") or ""
                            n_attr = int(s_el.get("n") or "999")
                            if sid:
                                omw_entry_senses.append((wf, pos, sid, n_attr))
                                funnel["wnja"]["omwEngSenseLinks"] += 1
                elem.clear()
            elif tag == "Synset":
                sid = elem.get("id") or ""
                ili = elem.get("ili") or ""
                if sid and ili:
                    omw_synset_ili[sid] = ili
                    funnel["wnja"]["omwSynsets"] += 1
                ex_el = elem.find("Example")
                if ex_el is not None and ex_el.text and sid:
                    omw_synset_en_ex[sid] = ex_el.text.strip()
                elem.clear()

    wnja_synset_ili: dict[str, str] = {}
    wnja_ili_ja_lemmas: dict[str, list[str]] = defaultdict(list)
    wnja_ili_ja_ex: dict[str, str] = {}
    wnja_ili_ja_def: dict[str, str] = {}
    wnja_entry_senses: list[tuple[str, str]] = []  # (ja_lemma, wnja_synset_id)

    with tarfile.open(wnja_txz, "r:xz") as tf:
        wnja_lic_f = tf.extractfile("wnja/LICENSE")
        if wnja_lic_f:
            (licenses_dir / "WNJA_LICENSE.txt").write_bytes(wnja_lic_f.read())
        fobj = tf.extractfile("wnja/wnja-2.1.xml")
        for _ev, elem in ET.iterparse(fobj, events=("end",)):
            tag = elem.tag
            if tag == "LexicalEntry":
                lemma_el = elem.find("Lemma")
                if lemma_el is not None:
                    wf = (lemma_el.get("writtenForm") or "").strip()
                    if wf:
                        for s_el in elem.findall("Sense"):
                            sid = s_el.get("synset") or ""
                            if sid:
                                wnja_entry_senses.append((wf, sid))
                elem.clear()
            elif tag == "Synset":
                sid = elem.get("id") or ""
                ili = elem.get("ili") or ""
                if sid and ili:
                    wnja_synset_ili[sid] = ili
                    def_el = elem.find("Definition")
                    if def_el is not None and def_el.text:
                        dt = def_el.text.strip()
                        if dt and ili not in wnja_ili_ja_def:
                            wnja_ili_ja_def[ili] = dt
                            funnel["wnja"]["jaDefinitions"] += 1
                    ex_el = elem.find("Example")
                    if ex_el is not None and ex_el.text:
                        et = ex_el.text.strip()
                        if et and ili not in wnja_ili_ja_ex:
                            wnja_ili_ja_ex[ili] = et
                            funnel["wnja"]["jaExamples"] += 1
                elem.clear()

    for ja_lemma, wnja_sid in wnja_entry_senses:
        ili = wnja_synset_ili.get(wnja_sid)
        if not ili:
            continue
        lst = wnja_ili_ja_lemmas[ili]
        if ja_lemma not in lst:
            lst.append(ja_lemma)
    funnel["wnja"]["wnjaSynsetsWithJa"] = len(wnja_ili_ja_lemmas)

    matched_ilis: set[str] = set()
    # Preserve homograph & sense number order cleanly
    omw_entry_senses.sort(key=lambda x: (x[0].lower(), x[1], x[3], x[2]))
    wn_order_counter: dict[str, int] = defaultdict(int)
    for eng_lemma, eng_pos, omw_sid, _n_attr in omw_entry_senses:
        funnel["wnja"]["rawEngSenseLinks"] += 1
        ili = omw_synset_ili.get(omw_sid)
        if not ili:
            funnel["wnja"]["droppedNoJapaneseSynset"] += 1
            continue
        ja_list = wnja_ili_ja_lemmas.get(ili)
        if not ja_list:
            funnel["wnja"]["droppedNoJapaneseSynset"] += 1
            continue
        matched_ilis.add(ili)
        display_hw = eng_lemma.replace("_", " ").strip()
        norm = normalize_headword(display_hw)
        if not norm:
            funnel["wnja"]["droppedEmptyNorm"] += 1
            continue
        funnel["wnja"]["parsedLinks"] += 1
        pos_ja = WN_POS_MAP.get(eng_pos, eng_pos)
        eid = get_or_create_entry(display_hw, norm, "wnja", "", pos_ja)
        source_stats["wnja"]["entries"].add(norm)
        if " " in norm:
            source_stats["wnja"]["idioms"].add(norm)
        wn_order_counter[norm] += 1
        ja_text = "、".join(ja_list)
        ja_def = wnja_ili_ja_def.get(ili, "")
        usage = f"synset定義: {ja_def}" if ja_def else "synset対応語彙"
        ex_en = omw_synset_en_ex.get(omw_sid, "")
        ex_ja = wnja_ili_ja_ex.get(ili, "")
        if add_sense(
            eid, "wnja", wn_order_counter[norm], pos_ja, ja_text,
            usage_note=usage, example_en=ex_en, example_ja=ex_ja, original_ref=ili,
        ):
            source_stats["wnja"]["senses"] += 1
    funnel["wnja"]["iliMatchedSynsets"] = len(matched_ilis)

    # --- Source 5b: Explicit source-paired embedded synonym phrases (e.g. JAWiktionary 同義句:) ---
    for phrase, phrase_norm, p_pos, p_gloss, p_ref in pending_embedded_phrases:
        if phrase_norm not in entry_id_map:
            eid = get_or_create_entry(phrase, phrase_norm, "jawiktionary", "", p_pos or "熟語・表現")
            source_stats["jawiktionary"]["entries"].add(phrase_norm)
            if " " in phrase_norm:
                source_stats["jawiktionary"]["idioms"].add(phrase_norm)
            if add_sense(
                eid, "jawiktionary", 1, p_pos or "熟語・表現", p_gloss,
                usage_note="成句・明示的同義句", original_ref=p_ref,
            ):
                source_stats["jawiktionary"]["senses"] += 1
                funnel["jawiktionary"]["embeddedSynPhrasesAdded"] += 1
                entry_meta_tags_map[phrase_norm].add("wikt_idiom")

    # --- Validate ENWiktionary alt_of/form_of links strictly against existing entries ---
    for vf, tgt, rel, gloss_raw in pending_enwikt_variants:
        if tgt in entry_id_map and vf != tgt:
            add_variant(vf, tgt, rel, "enwiktionary", gloss_raw)
            funnel["enwiktionary"]["variantLinksCaptured"] += 1

    # --- Validate multi-hop redirect reachability & retain unresolved JAWiktionary redirect senses ---
    adj_variants: dict[str, set[str]] = defaultdict(set)
    for (vf, tf, _rel, _src) in variant_rows:
        adj_variants[vf].add(tf)
    for form_k, lemma_set in lemma_lookup.items():
        adj_variants[form_k].update(lemma_set)

    def resolves_to_entry(start_hw: str, max_hops: int = 4) -> tuple[bool, list[str], bool]:
        """BFS with cycle prevention. Returns (reachable, terminal_targets, saw_cycle)."""
        visited = {start_hw}
        frontier = [start_hw]
        saw_cycle = False
        found_targets: list[str] = []
        for _hop in range(max_hops):
            next_frontier: list[str] = []
            for cur_hw in frontier:
                for nxt in sorted(adj_variants.get(cur_hw, ())):
                    if nxt in visited:
                        saw_cycle = True
                        continue
                    visited.add(nxt)
                    if nxt in entry_id_map:
                        found_targets.append(nxt)
                    else:
                        next_frontier.append(nxt)
            if found_targets or not next_frontier:
                break
            frontier = next_frontier
        return (len(found_targets) > 0, found_targets[:5], saw_cycle)

    retained_redirect_count = 0
    resolved_direct_count = 0
    resolved_multihop_count = 0
    cycle_detected_count = 0
    for norm_hw, rec in sorted(deferred_jawikt_redirects.items()):
        if norm_hw in entry_id_map:
            continue
        direct_hits = [t for t in sorted(rec["targets"]) if t in entry_id_map]
        if direct_hits:
            resolved_direct_count += 1
            continue
        reachable, _terms, saw_cycle = resolves_to_entry(norm_hw)
        if saw_cycle:
            cycle_detected_count += 1
        if reachable:
            resolved_multihop_count += 1
            continue
        # Target does NOT exist in dictionary_entries -> RETAIN original redirect sense verbatim!
        eid = get_or_create_entry(rec["word"], norm_hw, "jawiktionary", rec["ipa"], rec["pos_ja"])
        source_stats["jawiktionary"]["entries"].add(norm_hw)
        if " " in norm_hw:
            source_stats["jawiktionary"]["idioms"].add(norm_hw)
        for s_idx, (s_pos, s_text) in enumerate(rec["senses"], 1):
            if add_sense(
                eid, "jawiktionary", s_idx, s_pos, s_text,
                usage_note="参照項目（参照先未収録）", original_ref="redirect_retained",
            ):
                source_stats["jawiktionary"]["senses"] += 1
        retained_redirect_count += 1
    funnel["jawiktionary"]["retainedUnresolvedRedirectEntries"] = retained_redirect_count

    # Filter final variants table to rows that are useful (target exists OR target chains to an existing entry)
    final_variant_rows: list[tuple[str, str, str, str, str]] = []
    valid_variant_sources: set[str] = set()
    variant_relation_counts: Counter[str] = Counter()
    for (vf, tf, rel, src), orig_gloss in sorted(variant_rows.items()):
        if vf == tf:
            continue
        if tf in entry_id_map:
            keep = True
        else:
            ok_chain, _, _ = resolves_to_entry(tf, max_hops=3)
            keep = ok_chain
        if keep:
            final_variant_rows.append((vf, tf, rel, src, orig_gloss))
            valid_variant_sources.add(vf)
            variant_relation_counts[rel] += 1

    # Audit the 6 canonical example redirects explicitly requested
    audit_examples = ["aargh", "about face", "abidden", "absolete", "according to one's lights", "turn arounds"]
    example_traces: dict[str, dict] = {}
    for ex in audit_examples:
        ex_norm = normalize_headword(ex)
        v_hits = [
            {"target": tf, "relation": rel, "source": src, "targetInDict": tf in entry_id_map}
            for (vf, tf, rel, src, _g) in final_variant_rows if vf == ex_norm
        ]
        inf_hits = sorted(lemma_lookup.get(ex_norm, set()))
        ok_chain, chain_terms, _ = resolves_to_entry(ex_norm)
        example_traces[ex] = {
            "inEntries": ex_norm in entry_id_map,
            "inflections": inf_hits,
            "variants": v_hits,
            "resolvesTo": chain_terms if ok_chain else [],
            "searchable": (ex_norm in entry_id_map) or bool(v_hits) or any(l in entry_id_map for l in inf_hits),
        }

    redirect_audit = {
        "jawiktDeferredEntries": len(deferred_jawikt_redirects),
        "resolvedDirect": resolved_direct_count,
        "resolvedMultihop": resolved_multihop_count,
        "retainedAsStandalone": retained_redirect_count,
        "cyclesBlocked": cycle_detected_count,
        "variantPairs": len(final_variant_rows),
        "variantForms": len(valid_variant_sources),
        "variantRelationBreakdown": dict(sorted(variant_relation_counts.items())),
        "exampleTraces": example_traces,
    }

    # 5. 見出し語分類 & エントリ・語義・活用形・構造化熟語パターン投入
    print(f"Classifying and inserting {len(entry_id_map)} entries and {len(pending_senses)} senses...")
    entry_kind_counts: Counter[str] = Counter()
    pending_entries: list[tuple] = []
    entry_kind_map: dict[str, str] = {}
    entries_with_ipa = 0

    for norm_hw, eid in entry_id_map.items():
        disp = entry_display_map[norm_hw]
        ipa = entry_ipa_map[norm_hw]
        if ipa:
            entries_with_ipa += 1
        wc = len(norm_hw.split(" "))
        kind = classify_entry_kind(
            disp, norm_hw, entry_all_pos_map[norm_hw], entry_sources_map[norm_hw], entry_meta_tags_map.get(norm_hw)
        )
        entry_kind_map[norm_hw] = kind
        entry_kind_counts[kind] += 1
        is_idiom_flag = 1 if kind in {"phrasal_verb", "idiom", "fixed_expression"} else 0
        pending_entries.append((
            eid, disp, norm_hw, ipa, entry_pos_map[norm_hw], is_idiom_flag, wc, kind,
        ))

    cur.executemany(
        """INSERT INTO dictionary_entries
           (entry_id, headword, normalized_headword, ipa, primary_pos, is_idiom, word_count, entry_kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        pending_entries,
    )
    cur.executemany(
        """INSERT INTO dictionary_senses
           (entry_id, source_id, source_order, sense_order, pos, sense_text, usage_note, grammar_pattern, example_en, example_ja, original_ref)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        pending_senses,
    )

    print(f"Inserting {len(inflection_pairs)} inflection pairs...")
    cur.executemany(
        "INSERT OR IGNORE INTO inflections (inflected_form, lemma, source_id) VALUES (?, ?, ?)",
        [(f, l, src) for (f, l), src in inflection_pairs.items()],
    )

    print(f"Inserting {len(final_variant_rows)} variant/cross-ref pairs ({len(valid_variant_sources)} forms)...")
    cur.executemany(
        "INSERT OR IGNORE INTO variants (variant_form, target_headword, relation_type, source_id, original_gloss) VALUES (?, ?, ?, ?, ?)",
        final_variant_rows,
    )

    print("Building structured idiom pattern inverted index...")
    pattern_rows = []
    index_rows = []
    pattern_type_counts: Counter[str] = Counter()
    pattern_id = 1
    separable_count = 0
    passive_count = 0
    for norm_hw, eid in entry_id_map.items():
        if " " not in norm_hw:
            continue
        extracted = extract_idiom_pattern(norm_hw, entry_kind_map[norm_hw], entry_all_pos_map[norm_hw], lemma_lookup)
        if extracted is None:
            continue
        pattern_rows.append((
            pattern_id,
            eid,
            entry_display_map[norm_hw],
            norm_hw,
            json.dumps(extracted["tokens"], ensure_ascii=False),
            json.dumps(extracted["roles"], ensure_ascii=False),
            len(extracted["tokens"]),
            extracted["min_span"],
            extracted["max_span"],
            extracted["is_separable"],
            extracted["slot_after_index"],
            extracted["allows_passive"],
            extracted["article_mode"],
            extracted["pattern_type"],
        ))
        pattern_type_counts[extracted["pattern_type"]] += 1
        separable_count += extracted["is_separable"]
        passive_count += extracted["allows_passive"]
        for tok in extracted["anchors"]:
            index_rows.append((tok, pattern_id))
        pattern_id += 1

    cur.executemany(
        """INSERT INTO idiom_patterns
           (pattern_id, entry_id, headword, normalized_headword, tokens_json, token_roles_json,
            token_count, min_span, max_span, is_separable, slot_after_index, allows_passive, article_mode, pattern_type)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        pattern_rows,
    )
    cur.executemany(
        "INSERT INTO idiom_token_index (anchor_token, pattern_id) VALUES (?, ?)",
        index_rows,
    )

    sources_meta = [
        (
            "ejdict", "EJDict-hand", "v2.1.0",
            "CC0 1.0 Universal (Public Domain)",
            "https://github.com/kujirahand/EJDict", today,
            "英和学習・一般辞書（品詞・可算/不可算・語法・発音記号付き）", 1,
            len(source_stats["ejdict"]["entries"]),
            len(source_stats["ejdict"]["idioms"]),
            source_stats["ejdict"]["senses"],
        ),
        (
            "freedict_wikdict", "FreeDict + WikDict (eng-jpn)", "2026.12.07",
            "CC BY-SA 4.0",
            "https://download.freedict.org/dictionaries/eng-jpn/2026.12.07/", today,
            "Wiktionary/DBnary由来バイリンガル英和辞書（IPA・品詞・英語定義付き）", 2,
            len(source_stats["freedict_wikdict"]["entries"]),
            len(source_stats["freedict_wikdict"]["idioms"]),
            source_stats["freedict_wikdict"]["senses"],
        ),
        (
            "jawiktionary", "Japanese Wiktionary (Kaikki/Wiktextract)", "ja-extract",
            "CC BY-SA 4.0",
            "https://kaikki.org/dictionary/downloads/ja/ja-extract.jsonl.gz", today,
            "日本語版ウィクショナリー英語見出し語（成句・例文・IPA・活用形付き）", 3,
            len(source_stats["jawiktionary"]["entries"]),
            len(source_stats["jawiktionary"]["idioms"]),
            source_stats["jawiktionary"]["senses"],
        ),
        (
            "enwiktionary", "English Wiktionary (Japanese translations via Kaikki/Wiktextract)", "2026-10-30",
            "CC BY-SA 4.0",
            "https://kaikki.org/dictionary/English/kaikki.org-dictionary-English.jsonl.gz", today,
            "英語版ウィクショナリー英語見出し語の日本語訳（成句・複合語・IPA・活用形付き）", 4,
            len(source_stats["enwiktionary"]["entries"]),
            len(source_stats["enwiktionary"]["idioms"]),
            source_stats["enwiktionary"]["senses"],
        ),
        (
            "wnja", "Japanese WordNet + OMW-en", "v2.1 / omw-en 2.0",
            "Japanese WordNet License (NICT) & Princeton WordNet 3.0 License",
            "https://github.com/bond-lab/wnja/releases/tag/v2.1", today,
            "OMW-en 2.0 と ILI 完全アライメント済みの同義対応語彙（日本語定義・例文付き）", 5,
            len(source_stats["wnja"]["entries"]),
            len(source_stats["wnja"]["idioms"]),
            source_stats["wnja"]["senses"],
        ),
    ]
    cur.executemany(
        """INSERT INTO dictionary_sources
           (source_id, name, version, license_name, source_url, fetched_date, data_nature, display_order, entry_count, idiom_count, sense_count)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        sources_meta,
    )

    total_entries = len(entry_id_map)
    total_multi_word = sum(1 for k in entry_id_map if " " in k)
    total_idiom_flagged = sum(1 for r in pending_entries if r[5] == 1)
    total_senses = len(pending_senses)
    total_inflections = cur.execute("SELECT COUNT(*) FROM inflections").fetchone()[0]
    total_patterns = len(pattern_rows)

    meta_kv = {
        "schema_version": "2",
        "build_date": today,
        "total_entries": str(total_entries),
        "total_single_words": str(total_entries - total_multi_word),
        "total_multi_word": str(total_multi_word),
        "total_idioms": str(total_idiom_flagged),
        "total_senses": str(total_senses),
        "total_inflections": str(total_inflections),
        "total_idiom_patterns": str(total_patterns),
        "entries_with_ipa": str(entries_with_ipa),
        "raw_ipa_count": str(len(ipa_map)),
        "ipa_source": "open-dict-data/ipa-dict en_US (MIT License)",
        "ipa_count": str(len(ipa_map)),
        "lemma_source": "michmech/lemmatization-lists (ODbL) + jawiktionary/enwiktionary forms (CC BY-SA 4.0) + supplemental irregular table",
        "separable_patterns": str(separable_count),
        "passive_patterns": str(passive_count),
        "total_variant_pairs": str(len(final_variant_rows)),
        "total_variant_forms": str(len(valid_variant_sources)),
        "redirect_audit_json": json.dumps(redirect_audit, ensure_ascii=False),
        "dict_revision": "5.0",
    }
    cur.executemany("INSERT INTO dict_meta (key, value) VALUES (?, ?)", list(meta_kv.items()))

    print("Creating SQLite indexes & vacuuming...")
    cur.executescript("""
    CREATE INDEX idx_senses_entry_order ON dictionary_senses(entry_id, source_order, sense_order);
    CREATE INDEX idx_inflections_form ON inflections(inflected_form);
    CREATE INDEX idx_variants_form ON variants(variant_form);
    CREATE INDEX idx_idiom_anchor ON idiom_token_index(anchor_token);
    CREATE INDEX idx_idiom_pattern_entry ON idiom_patterns(entry_id);
    CREATE INDEX idx_entries_is_idiom ON dictionary_entries(is_idiom);
    CREATE INDEX idx_entries_kind ON dictionary_entries(entry_kind);
    """)
    con.commit()
    con.execute("ANALYZE")
    con.execute("VACUUM")
    con.close()

    tmp_db.replace(out_db)
    db_size = out_db.stat().st_size
    db_sha = file_sha256(out_db)

    # assets/licenses へライセンス全文を同梱（アプリ内オフライン閲覧用）
    copy_license_assets(licenses_dir, asset_licenses_dir)

    metadata = {
        "schemaVersion": 2,
        "buildDate": today,
        "dbFileName": out_db.name,
        "dbSizeBytes": db_size,
        "dbSizeMB": round(db_size / (1024 * 1024), 2),
        "dbSha256": db_sha,
        "totals": {
            "entries": total_entries,
            "singleWords": total_entries - total_multi_word,
            "multiWordEntries": total_multi_word,
            "idiomsAndMultiWord": total_multi_word,
            "idiomsClassified": total_idiom_flagged,
            "senses": total_senses,
            "inflections": total_inflections,
            "variantPairs": len(final_variant_rows),
            "variantForms": len(valid_variant_sources),
            "idiomPatterns": total_patterns,
            "separablePatterns": separable_count,
            "passivePatterns": passive_count,
            "entriesWithIpa": entries_with_ipa,
            "rawIpaEntries": len(ipa_map),
            "ipaEntries": len(ipa_map),
        },
        "entryKindBreakdown": dict(sorted(entry_kind_counts.items())),
        "patternTypeBreakdown": dict(sorted(pattern_type_counts.items())),
        "redirectAudit": redirect_audit,
        "conversionStats": funnel,
        "sources": [
            {
                "id": s[0], "name": s[1], "version": s[2], "license": s[3],
                "url": s[4], "fetchedDate": s[5], "dataNature": s[6],
                "displayOrder": s[7], "entryCount": s[8], "idiomCount": s[9], "senseCount": s[10],
            }
            for s in sources_meta
        ],
        "auxiliarySources": [
            {
                "id": "ipa_dict",
                "name": "open-dict-data/ipa-dict (en_US)",
                "license": "MIT License",
                "url": "https://github.com/open-dict-data/ipa-dict",
                "fetchedDate": today,
                "recordCount": len(ipa_map),
                "matchedEntryCount": entries_with_ipa,
            },
            {
                "id": "lemmatization_en",
                "name": "michmech/lemmatization-lists (lemmatization-en.txt)",
                "license": "ODC Open Database License (ODbL)",
                "url": "https://github.com/michmech/lemmatization-lists",
                "fetchedDate": today,
                "recordCount": funnel["lemmatization_en"]["keptPairs"],
                "supplementalCount": funnel["lemmatization_en"]["supplementalAdded"],
                "totalInflections": total_inflections,
            },
        ],
    }
    meta_out.parent.mkdir(parents=True, exist_ok=True)
    meta_out.write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(metadata["totals"], ensure_ascii=False, indent=2))
    print("Entry kinds:", json.dumps(metadata["entryKindBreakdown"], ensure_ascii=False))
    print("Conversion funnel:", json.dumps(funnel, ensure_ascii=False, indent=2))
    print(f"Built {out_db} ({metadata['dbSizeMB']} MB, sha256={db_sha})")
    return metadata


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-dir", type=Path, default=Path("/tmp/lextract_raw"))
    ap.add_argument("--out-db", type=Path, default=DEFAULT_OUT_DB)
    ap.add_argument("--meta-out", type=Path, default=DEFAULT_META_OUT)
    ap.add_argument("--licenses-dir", type=Path, default=DEFAULT_LICENSES_DIR)
    ap.add_argument("--asset-licenses-dir", type=Path, default=DEFAULT_ASSET_LICENSES_DIR)
    args = ap.parse_args()
    build_database(args.raw_dir, args.out_db, args.meta_out, args.licenses_dir, args.asset_licenses_dir)
