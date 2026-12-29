#!/usr/bin/env python3
"""
Lextract 実データ自動検証・ベンチマークスクリプト (Schema v2 / F1計測対応)
"""
from __future__ import annotations

import html
import json
import re
import sqlite3
import statistics
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
ANDROID_DIR = SCRIPT_DIR.parent
REPO_ROOT = ANDROID_DIR.parent

DB_PATH = ANDROID_DIR / "app" / "src" / "main" / "assets" / "lextract_dict.db"
META_PATH = ANDROID_DIR / "app" / "src" / "main" / "assets" / "dictionary_metadata.json"

ARTICLES = {"a", "an", "the"}
BE_VERBS = {"be", "am", "is", "are", "was", "were", "been", "being"}
CLAUSE_BOUNDARIES = {
    "because", "although", "though", "while", "when", "where", "unless",
    "until", "since", "before", "after", "if", "which", "who", "whom", "whose",
    "but", "nor", "yet",
}
SENTENCE_BREAK_RE = re.compile(r"[.?!;:]")
TOKEN_RE = re.compile(r"[^\W\d_]+(?:['\u2019][^\W\d_]+)*", re.UNICODE)
PRONOUN_OBJ = {"it", "them", "him", "her", "me", "us", "you", "this", "that", "these", "those", "oneself", "himself", "herself", "themselves", "myself", "yourself", "ourselves", "itself"}
MODIFIERS = ARTICLES | {"great", "good", "full", "careful", "special", "close", "quick", "brief", "deep", "strong", "serious", "real", "fresh", "new", "big", "small", "short", "long", "little", "much", "some", "any", "every", "no", "my", "your", "his", "her", "its", "our", "their"}


def lookup_inflections(cur, form: str) -> list[str]:
    return [r[0] for r in cur.execute("SELECT lemma FROM inflections WHERE inflected_form=?", (form,)).fetchall()]


def exists_entry(cur, hw: str) -> bool:
    return cur.execute("SELECT 1 FROM dictionary_entries WHERE normalized_headword=? LIMIT 1", (hw,)).fetchone() is not None


def fetch_entry(cur, hw: str) -> dict | None:
    row = cur.execute(
        "SELECT entry_id, headword, ipa, primary_pos, is_idiom, entry_kind FROM dictionary_entries WHERE normalized_headword=?",
        (hw,),
    ).fetchone()
    if not row:
        return None
    eid, disp, ipa, pos, is_idiom, kind = row
    senses = cur.execute(
        """SELECT source_id, source_order, sense_order, pos, sense_text, usage_note, grammar_pattern, example_en, example_ja
           FROM dictionary_senses WHERE entry_id=? ORDER BY source_order ASC, sense_order ASC""",
        (eid,),
    ).fetchall()
    return {
        "headword": disp,
        "normalizedHeadword": hw,
        "ipa": ipa,
        "primaryPos": pos,
        "isIdiom": bool(is_idiom),
        "entryKind": kind,
        "senses": [
            {
                "sourceId": s[0], "sourceOrder": s[1], "senseOrder": s[2], "pos": s[3],
                "senseText": s[4], "usageNote": s[5], "grammarPattern": s[6],
                "exampleEn": s[7], "exampleJa": s[8],
            }
            for s in senses
        ],
    }


def analyze_sentence(cur, sentence: str, infl_cache: dict[str, list[str]]) -> list[dict]:
    toks = []
    prev_end = 0
    for m in TOKEN_RE.finditer(sentence):
        gap_text = sentence[prev_end : m.start()]
        sentence_break_before = bool(SENTENCE_BREAK_RE.search(gap_text)) and len(toks) > 0
        raw = m.group(0)
        norm = raw.lower().replace("\u2019", "'")
        if norm not in infl_cache:
            infl_cache[norm] = lookup_inflections(cur, norm)
        lemmas = {norm} | set(infl_cache[norm])
        toks.append({
            "raw": raw, "norm": norm, "start": m.start(), "end": m.end(),
            "lemmas": lemmas, "break_before": sentence_break_before,
        })
        prev_end = m.end()
    return toks


def has_sentence_break(sent: list[dict], start_i: int, end_i: int) -> bool:
    for idx in range(start_i + 1, end_i + 1):
        if sent[idx]["break_before"]:
            return True
    return False


def tok_matches(tok: dict, expected: str) -> bool:
    return expected in tok["lemmas"] or tok["norm"] == expected


def match_forward(ptoks: list[str], roles: list[str], sent: list[dict], target_idx: int,
                  max_span: int, is_sep: bool, slot_after: int, article_mode: str) -> list[int] | None:
    is_compound_strict = (not is_sep and article_mode == "fixed" and max_span == len(ptoks))
    w_start = max(0, target_idx - max_span - 2)
    w_end = min(len(sent) - 1, target_idx + max_span + 1)

    for st in range(w_start, w_end + 1):
        if not tok_matches(sent[st], ptoks[0]):
            continue
        res = _rec_match(
            ptoks, roles, 1, st + 1, sent, [st],
            is_sep, slot_after, article_mode, is_compound_strict,
            target_idx, max_span, st,
        )
        if res is not None:
            return res
    return None


def _rec_match(ptoks, roles, p_i, s_i, sent, matched, is_sep, slot_after, article_mode, is_strict, target_idx, max_span, st_idx):
    if p_i >= len(ptoks):
        return matched if target_idx in matched else None
    if s_i >= len(sent):
        return None
    exp = ptoks[p_i]
    role = roles[p_i] if p_i < len(roles) else "fixed"
    prev_sent_idx = matched[-1]

    # 任意冠詞
    if role == "opt_article" or (article_mode == "optional" and exp in ARTICLES):
        if not sent[s_i]["break_before"] and sent[s_i]["norm"] in ARTICLES:
            r = _rec_match(ptoks, roles, p_i + 1, s_i + 1, sent, matched + [s_i], is_sep, slot_after, article_mode, is_strict, target_idx, max_span, st_idx)
            if r is not None:
                return r
        return _rec_match(ptoks, roles, p_i + 1, s_i, sent, matched, is_sep, slot_after, article_mode, is_strict, target_idx, max_span, st_idx)

    # 複合語・非分離固定表現は厳密な隣接のみ
    if is_strict:
        if sent[s_i]["break_before"]:
            return None
        if tok_matches(sent[s_i], exp):
            return _rec_match(ptoks, roles, p_i + 1, s_i + 1, sent, matched + [s_i], is_sep, slot_after, article_mode, is_strict, target_idx, max_span, st_idx)
        return None

    # スロット位置（例: put [OBJ] off, take [OBJ] into account）
    at_slot = is_sep and (p_i - 1 == slot_after)
    if at_slot:
        max_gap = min(10, max(1, max_span - len(ptoks)))
    elif article_mode == "optional" and role == "noun_inflect":
        max_gap = 3
    else:
        max_gap = 0

    max_s = min(len(sent) - 1, s_i + max_gap)
    for pos in range(s_i, max_s + 1):
        if pos - st_idx + 1 > max_span:
            break
        if has_sentence_break(sent, prev_sent_idx, pos):
            break
        if pos > s_i:
            gw = sent[pos - 1]["norm"]
            if gw in CLAUSE_BOUNDARIES:
                break
            # 等位接続詞 "and"/"or" の直後が動詞（-ed等）の場合は別節とみなして遮断（NP並列 "books and papers" は許容）
            if gw in {"and", "or"} and pos < len(sent):
                next_w = sent[pos]["norm"]
                if next_w.endswith("ed") or next_w in {"is", "are", "was", "were", "has", "have", "had", "will", "would", "can", "could", "went", "came", "took", "made", "gave", "put", "got", "saw", "ran", "sat", "stood", "climbed", "turned", "left", "found", "began", "said"}:
                    break
            if not at_slot and gw not in MODIFIERS:
                break
        if tok_matches(sent[pos], exp):
            r = _rec_match(ptoks, roles, p_i + 1, pos + 1, sent, matched + [pos], is_sep, slot_after, article_mode, is_strict, target_idx, max_span, st_idx)
            if r is not None:
                return r
    return None


def match_passive(ptoks: list[str], roles: list[str], sent: list[dict], target_idx: int, max_span: int) -> list[int] | None:
    vtok = ptoks[0]
    rest = [(t, roles[i] if i < len(roles) else "fixed") for i, t in enumerate(ptoks[1:], start=1) if t not in ARTICLES]
    if not rest:
        return None
    w_start = max(0, target_idx - max_span - 3)
    w_end = min(len(sent) - 1, target_idx + max_span + 3)
    for vp in range(w_start, w_end + 1):
        if not tok_matches(sent[vp], vtok):
            continue
        has_be = (
            (vp - 1 >= 0 and not sent[vp]["break_before"] and sent[vp - 1]["norm"] in BE_VERBS)
            or (vp - 2 >= 0 and not sent[vp]["break_before"] and not sent[vp - 1]["break_before"]
                and sent[vp - 2]["norm"] in BE_VERBS and sent[vp - 1]["norm"].endswith("ly"))
        )
        if not has_be:
            continue
        ids = [vp]
        cur_p = vp + 1
        ok = True
        for rt, _rrole in rest:
            found = None
            for pos in range(cur_p, min(len(sent), cur_p + 3)):
                if has_sentence_break(sent, ids[-1], pos):
                    break
                if pos > cur_p and sent[pos - 1]["norm"] in CLAUSE_BOUNDARIES:
                    break
                if tok_matches(sent[pos], rt):
                    found = pos
                    break
            if found is None:
                ok = False
                break
            ids.append(found)
            cur_p = found + 1
        if ok and target_idx in ids:
            return ids
    return None


def detect_idioms(cur, sentence: str, target_word: str, infl_cache: dict[str, list[str]]) -> list[str]:
    toks = analyze_sentence(cur, sentence, infl_cache)
    t_idx = next((i for i, t in enumerate(toks) if t["norm"] == target_word.lower()), -1)
    if t_idx < 0:
        return []
    anchors = list(toks[t_idx]["lemmas"])
    ph = ",".join("?" for _ in anchors)
    rows = cur.execute(
        f"""SELECT DISTINCT p.pattern_id, p.headword, p.normalized_headword, p.tokens_json, p.token_roles_json,
                            p.max_span, p.is_separable, p.slot_after_index, p.allows_passive, p.article_mode
            FROM idiom_token_index i
            JOIN idiom_patterns p ON p.pattern_id = i.pattern_id
            WHERE i.anchor_token IN ({ph})""",
        anchors,
    ).fetchall()

    hits = []
    for _pid, _hw, norm_hw, tjson, rjson, max_span, is_sep, slot_after, allows_pas, article_mode in rows:
        ptoks = json.loads(tjson)
        roles = json.loads(rjson) if rjson else []
        if len(ptoks) < 2:
            continue
        matched = match_forward(ptoks, roles, toks, t_idx, max_span, bool(is_sep), slot_after, article_mode)
        if matched is None and allows_pas:
            matched = match_passive(ptoks, roles, toks, t_idx, max_span)
        if matched is not None and t_idx in matched:
            hits.append(norm_hw)
    return sorted(set(hits))


def run():
    con = sqlite3.connect(str(DB_PATH))
    cur = con.cursor()
    meta = json.loads(META_PATH.read_text(encoding="utf-8"))
    infl_cache: dict[str, list[str]] = {}

    # 1. 原形特定テスト（曖昧語・不規則・規則）
    lemma_tests = [
        ("children", ["child"]),
        ("worked", ["work"]),
        ("brought", ["bring"]),
        ("running", ["run"]),
        ("studies", ["study"]),
        ("better", ["better", "good", "well"]),
        ("biggest", ["big"]),
        ("saw", ["saw", "see"]),
        ("found", ["found", "find"]),
        ("left", ["left", "leave"]),
        ("rose", ["rose", "rise"]),
        ("lay", ["lay", "lie"]),
        ("leaves", ["leave", "leaf"]),
        ("took", ["take"]),
        ("taken", ["take"]),
        ("criteria", ["criterion"]),
        ("analyses", ["analysis"]),
    ]
    lemma_results = []
    for surface, expected in lemma_tests:
        got = set()
        if exists_entry(cur, surface):
            got.add(surface)
        for lm in lookup_inflections(cur, surface):
            if exists_entry(cur, lm):
                got.add(lm)
        passed = all(e in got for e in expected)
        lemma_results.append({"surface": surface, "expected": expected, "actual": sorted(got), "passed": passed})

    # 2. 熟語・複合語検出テスト（正例21 + 負例15 = 36件）
    # ※ "take part in" / "come up with" / "deal with" は原辞書に完全一致見出し語が存在しないため別枠で記録
    idiom_tests = [
        # Positives (21)
        {"sentence": "She took part in the conference.", "target": "part", "expected": "take part", "shouldMatch": True},
        {"sentence": "She took the situation into account carefully.", "target": "account", "expected": "take into account", "shouldMatch": True},
        {"sentence": "She took the situation into account carefully.", "target": "took", "expected": "take into account", "shouldMatch": True},
        {"sentence": "They decided to put it off until Monday.", "target": "off", "expected": "put off", "shouldMatch": True},
        {"sentence": "He put the meeting off again.", "target": "put", "expected": "put off", "shouldMatch": True},
        {"sentence": "He put the very important board meeting off again.", "target": "off", "expected": "put off", "shouldMatch": True},
        {"sentence": "That factor was taken into account.", "target": "account", "expected": "take into account", "shouldMatch": True},
        {"sentence": "That factor was carefully taken into account.", "target": "taken", "expected": "take into account", "shouldMatch": True},
        {"sentence": "We made efforts to improve the system.", "target": "efforts", "expected": "make an effort", "shouldMatch": True},
        {"sentence": "We made a great effort to finish on time.", "target": "effort", "expected": "make an effort", "shouldMatch": True},
        {"sentence": "We are looking forward to the event.", "target": "forward", "expected": "look forward to", "shouldMatch": True},
        {"sentence": "She kept an eye on the children.", "target": "eye", "expected": "keep an eye on", "shouldMatch": True},
        {"sentence": "She kept a close eye on the children.", "target": "eye", "expected": "keep an eye on", "shouldMatch": True},
        {"sentence": "He got rid of the old furniture.", "target": "rid", "expected": "get rid of", "shouldMatch": True},
        {"sentence": "She brought the issue up during the meeting.", "target": "up", "expected": "bring up", "shouldMatch": True},
        {"sentence": "The issue was brought up during the meeting.", "target": "brought", "expected": "bring up", "shouldMatch": True},
        {"sentence": "He gave up smoking last year.", "target": "gave", "expected": "give up", "shouldMatch": True},
        {"sentence": "She decided to call off the wedding.", "target": "off", "expected": "call off", "shouldMatch": True},
        {"sentence": "He ran into an old friend yesterday.", "target": "into", "expected": "run into", "shouldMatch": True},
        {"sentence": "The plane took off on time.", "target": "off", "expected": "take off", "shouldMatch": True},
        {"sentence": "He put the books and papers away.", "target": "away", "expected": "put away", "shouldMatch": True},
        {"sentence": "That was an ad hoc solution.", "target": "hoc", "expected": "ad hoc", "shouldMatch": True},
        # Negatives (15)
        {"sentence": "She carefully closed the book while they put it off.", "target": "book", "expected": "put off", "shouldMatch": False},
        {"sentence": "She will put the pen down because the light turned off.", "target": "put", "expected": "put off", "shouldMatch": False},
        {"sentence": "He wants to look it forward to the party.", "target": "look", "expected": "look forward to", "shouldMatch": False},
        {"sentence": "He got the old chair rid of yesterday.", "target": "rid", "expected": "get rid of", "shouldMatch": False},
        {"sentence": "She kept the child an eye on all day.", "target": "eye", "expected": "keep an eye on", "shouldMatch": False},
        {"sentence": "He ran the room into yesterday.", "target": "into", "expected": "run into", "shouldMatch": False},
        {"sentence": "She took a walk in the park.", "target": "took", "expected": "take part", "shouldMatch": False},
        {"sentence": "He put the book on the table and turned off the lamp.", "target": "put", "expected": "put off", "shouldMatch": False},
        {"sentence": "They made a quick decision when the effort failed.", "target": "made", "expected": "make an effort", "shouldMatch": False},
        {"sentence": "The boy took the candy, and later his sister went into the account office.", "target": "took", "expected": "take into account", "shouldMatch": False},
        {"sentence": "She brought the chair. Up on the hill stood a tower.", "target": "brought", "expected": "bring up", "shouldMatch": False},
        {"sentence": "Please leave the door open for the dog.", "target": "leave", "expected": "leave of absence", "shouldMatch": False},
        {"sentence": "We should rest and read a book.", "target": "rest", "expected": "rest and recuperation", "shouldMatch": False},
        {"sentence": "He gave the book to Mary and climbed up the stairs.", "target": "gave", "expected": "give up", "shouldMatch": False},
        {"sentence": "They discussed a new policy while she stood on the bridge.", "target": "policy", "expected": "foreign policy", "shouldMatch": False},
    ]

    idiom_results = []
    idiom_timings = []
    tp = fp = tn = fn = 0
    for tc in idiom_tests:
        t0 = time.perf_counter()
        hits = detect_idioms(cur, tc["sentence"], tc["target"], infl_cache)
        dt_ms = (time.perf_counter() - t0) * 1000
        idiom_timings.append(dt_ms)
        matched = tc["expected"] in hits
        should = tc["shouldMatch"]
        if should and matched:
            tp += 1
        elif should and not matched:
            fn += 1
        elif not should and matched:
            fp += 1
        else:
            tn += 1
        passed = matched == should
        idiom_results.append({
            **tc, "matched": matched, "hitsCount": len(hits),
            "sampleHits": hits[:5], "elapsedMs": round(dt_ms, 2), "passed": passed,
        })

    precision = tp / (tp + fp) if (tp + fp) else 0.0
    recall = tp / (tp + fn) if (tp + fn) else 0.0
    f1 = 2 * precision * recall / (precision + recall) if (precision + recall) else 0.0

    # 3. 実検索レイテンシ計測（50語）
    bench_words = [
        "account", "consider", "run", "book", "good", "well", "time", "world", "make", "take",
        "put", "give", "find", "leave", "see", "know", "think", "work", "system", "policy",
        "economy", "science", "history", "nature", "language", "context", "decision", "effort",
        "process", "structure", "value", "meaning", "evidence", "analysis", "phenomenon", "criterion",
        "architecture", "philosophy", "integrity", "algorithm", "dictionary", "vocabulary",
        "take into account", "put off", "take part", "make an effort", "break down", "look up",
        "carry out", "set up",
    ]
    timings = []
    found_count = 0
    for w in bench_words:
        t0 = time.perf_counter()
        e = fetch_entry(cur, w)
        dt_ms = (time.perf_counter() - t0) * 1000
        timings.append(dt_ms)
        if e:
            found_count += 1

    # 4. Ankiエクスポートフォーマット検証
    sample_anki_lines = []
    for hw in ["account", "take into account", "consider"]:
        e = fetch_entry(cur, hw)
        if not e:
            continue
        back = "<br>".join(
            (f"【{s['pos']}】" if s["pos"] else "") + html.escape(s["senseText"].replace("\n", " ").replace("\t", " "))
            for s in e["senses"]
        )
        sample_anki_lines.append(f"{e['headword']}\t{back}")
    anki_valid = all(len(l.split("\t")) == 2 and "\n" not in l for l in sample_anki_lines)

    # 5. 実サンプル見出し語（UIインスペクタ表示用）
    sample_entries = []
    for hw in ["account", "consider", "take into account", "put off", "make an effort", "saw", "left", "found", "better"]:
        e = fetch_entry(cur, hw)
        if e:
            sample_entries.append(e)

    # 6. 原辞書に単独見出し語が存在しない表現の明示
    absent_headwords = [
        hw for hw in ("take part in", "come up with", "deal with")
        if not exists_entry(cur, hw)
    ]

    report = {
        "dictionary": meta,
        "lemmaTests": {
            "total": len(lemma_results),
            "passed": sum(1 for r in lemma_results if r["passed"]),
            "cases": lemma_results,
        },
        "idiomTests": {
            "total": len(idiom_results),
            "passed": sum(1 for r in idiom_results if r["passed"]),
            "tp": tp, "fp": fp, "tn": tn, "fn": fn,
            "precision": round(precision, 4),
            "recall": round(recall, 4),
            "f1": round(f1, 4),
            "avgElapsedMs": round(statistics.mean(idiom_timings), 2),
            "maxElapsedMs": round(max(idiom_timings), 2),
            "absentInSourceDicts": absent_headwords,
            "cases": idiom_results,
        },
        "lookupBenchmark": {
            "queries": len(bench_words),
            "hitCount": found_count,
            "avgMs": round(statistics.mean(timings), 3),
            "medianMs": round(statistics.median(timings), 3),
            "p95Ms": round(sorted(timings)[int(len(timings) * 0.95) - 1], 3),
            "maxMs": round(max(timings), 3),
            "environment": "Python 3.11 + SQLite (Linux sandbox)",
        },
        "ankiFormatCheck": {
            "passed": anki_valid,
            "sampleLines": [l[:160] + ("..." if len(l) > 160 else "") for l in sample_anki_lines],
        },
        "notFoundCheck": {
            "query": "xyzqwertynonexistent",
            "found": exists_entry(cur, "xyzqwertynonexistent"),
            "passed": not exists_entry(cur, "xyzqwertynonexistent"),
        },
    }

    (ANDROID_DIR / "docs").mkdir(parents=True, exist_ok=True)
    (ANDROID_DIR / "docs" / "verification_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    (REPO_ROOT / "src" / "data").mkdir(parents=True, exist_ok=True)
    (REPO_ROOT / "src" / "data" / "verification_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    (REPO_ROOT / "src" / "data" / "sample_entries.json").write_text(json.dumps(sample_entries, ensure_ascii=False, indent=2), encoding="utf-8")

    con.close()
    print(f"Lemma tests: {report['lemmaTests']['passed']}/{report['lemmaTests']['total']}")
    print(
        f"Idiom tests: {report['idiomTests']['passed']}/{report['idiomTests']['total']} "
        f"(TP={tp} FP={fp} TN={tn} FN={fn} | P={precision:.4f} R={recall:.4f} F1={f1:.4f} | avg {report['idiomTests']['avgElapsedMs']} ms)"
    )
    print(f"Lookup 50 queries: hit={found_count}/50, avg={report['lookupBenchmark']['avgMs']}ms, p95={report['lookupBenchmark']['p95Ms']}ms, max={report['lookupBenchmark']['maxMs']}ms")
    print(f"Anki format check: {report['ankiFormatCheck']['passed']}")
    print(f"Not-found check: {report['notFoundCheck']['passed']}")
    print(f"Absent headwords in raw sources: {absent_headwords}")
    failed_lemmas = [r for r in lemma_results if not r["passed"]]
    failed_idioms = [r for r in idiom_results if not r["passed"]]
    if failed_lemmas:
        print("FAILED LEMMAS:", failed_lemmas)
    if failed_idioms:
        print("FAILED IDIOMS:", failed_idioms)


if __name__ == "__main__":
    run()
