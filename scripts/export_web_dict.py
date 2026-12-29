#!/usr/bin/env python3
"""
Export Lextract Schema v2 SQLite dictionary into Web static JSON shards
with per-file SHA-256 checksums, entry_kind classification, and Schema v2
structured idiom patterns.

Usage:
  python3 scripts/export_web_dict.py --db /tmp/lextract_dict_v2.db --out-dir public/dict
"""

from __future__ import annotations

import argparse
import datetime
import gzip
import hashlib
import json
import sqlite3
from collections import Counter, defaultdict
from pathlib import Path

ROLE_CODE = {
    "verb_inflect": "v",
    "noun_inflect": "n",
    "opt_article": "o",
    "fixed": "f",
}

PATTERN_TYPE_CODE = {
    "idiom": "i",
    "phrasal_verb": "p",
    "fixed_expression": "e",
    "compound": "c",
    "technical_term": "t",
    "proper_noun": "r",
    "multi_word_unknown": "u",
}

ARTICLE_MODE_CODE = {
    "fixed": "f",
    "optional": "o",
}

ENTRY_KIND_CODE = {
    "single_word": "s",
    "phrasal_verb": "p",
    "idiom": "i",
    "fixed_expression": "e",
    "compound": "c",
    "technical_term": "t",
    "proper_noun": "r",
    "multi_word_unknown": "u",
}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def shard_key_for(norm_headword: str) -> str:
    if not norm_headword:
        return "_"
    ch = norm_headword[0].lower()
    if "a" <= ch <= "z":
        return ch
    return "_"


def compact_json_bytes(obj: object) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def gz_size(raw: bytes) -> int:
    return len(gzip.compress(raw, compresslevel=6))


def export_web_dict(db_path: Path, out_dir: Path, licenses_dir: Path | None = None) -> dict:
    if not db_path.exists() or db_path.stat().st_size == 0:
        raise FileNotFoundError(f"SQLite DB missing or empty: {db_path}")

    con = sqlite3.connect(str(db_path))
    cur = con.cursor()

    meta_kv = dict(cur.execute("SELECT key, value FROM dict_meta").fetchall())
    schema_version = int(meta_kv.get("schema_version", "1"))
    if schema_version < 2:
        raise RuntimeError(f"Expected Schema v2 SQLite DB, got schema_version={schema_version}")

    sources_rows = cur.execute(
        """
        SELECT source_id, name, version, license_name, source_url, fetched_date,
               data_nature, display_order, entry_count, idiom_count, sense_count
        FROM dictionary_sources
        ORDER BY display_order ASC
        """
    ).fetchall()
    source_order = [r[0] for r in sources_rows]
    source_idx_map = {sid: idx for idx, sid in enumerate(source_order)}
    sources_meta = [
        {
            "source_id": r[0],
            "name": r[1],
            "version": r[2],
            "license_name": r[3],
            "source_url": r[4],
            "fetched_date": r[5],
            "data_nature": r[6],
            "display_order": r[7],
            "entry_count": r[8],
            "idiom_count": r[9],
            "sense_count": r[10],
        }
        for r in sources_rows
    ]

    # Load all senses grouped by entry_id preserving strict (source_order, sense_order)
    senses_by_entry: dict[int, list[list[str | int]]] = defaultdict(list)
    total_senses = 0
    for (
        entry_id,
        source_id,
        pos,
        sense_text,
        usage_note,
        grammar_pattern,
        example_en,
        example_ja,
    ) in cur.execute(
        """
        SELECT entry_id, source_id, pos, sense_text, usage_note,
               grammar_pattern, example_en, example_ja
        FROM dictionary_senses
        ORDER BY entry_id ASC, source_order ASC, sense_order ASC, sense_id ASC
        """
    ):
        s_idx = source_idx_map.get(source_id, 0)
        tup: list[str | int] = [s_idx, pos or "", sense_text or ""]
        # Trim trailing empty optional fields for compact JSON size
        opt = [usage_note or "", grammar_pattern or "", example_en or "", example_ja or ""]
        while opt and opt[-1] == "":
            opt.pop()
        tup.extend(opt)
        senses_by_entry[entry_id].append(tup)
        total_senses += 1

    # Load entries into shards
    shards: dict[str, dict[str, list]] = defaultdict(dict)
    entry_kind_counts: Counter[str] = Counter()
    total_entries = 0
    single_words = 0
    multi_word_entries = 0
    idioms_classified = 0
    entries_with_ipa = 0

    for entry_id, headword, norm, ipa, primary_pos, is_idiom, word_count, entry_kind in cur.execute(
        """
        SELECT entry_id, headword, normalized_headword, ipa, primary_pos,
               is_idiom, word_count, entry_kind
        FROM dictionary_entries
        ORDER BY normalized_headword ASC
        """
    ):
        s_list = senses_by_entry.get(entry_id, [])
        sk = shard_key_for(norm)
        kind_code = ENTRY_KIND_CODE.get(entry_kind, "u")
        shards[sk][norm] = [
            headword,
            ipa or "",
            primary_pos or "",
            1 if is_idiom else 0,
            s_list,
            kind_code,
        ]
        total_entries += 1
        entry_kind_counts[entry_kind] += 1
        if word_count <= 1:
            single_words += 1
        else:
            multi_word_entries += 1
        if is_idiom:
            idioms_classified += 1
        if ipa and ipa.strip():
            entries_with_ipa += 1

    # Load inflections
    inflections: dict[str, list[str]] = defaultdict(list)
    inflection_pairs = 0
    for inflected, lemma in cur.execute(
        "SELECT inflected_form, lemma FROM inflections ORDER BY inflected_form ASC, lemma ASC"
    ):
        inflections[inflected].append(lemma)
        inflection_pairs += 1

    # Load separate variants/cross-references index (compact tuples: [target, relCode, sourceIdx])
    # Relation codes: i=inflection, s=spelling_variant, u=us_uk_variant, a=alt_form, c=contraction, b=abbreviation, m=multi_word_variant, x=cross_ref
    VARIANT_REL_CODE = {
        "inflection": "i",
        "spelling_variant": "s",
        "us_uk_variant": "u",
        "alt_form": "a",
        "contraction": "c",
        "abbreviation": "b",
        "multi_word_variant": "m",
        "cross_ref": "x",
    }
    variants_map: dict[str, list[list[str | int]]] = defaultdict(list)
    variant_pairs = 0
    has_variants_table = bool(
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='variants'").fetchone()
    )
    if has_variants_table:
        seen_vp: set[tuple[str, str, str, int]] = set()
        for vf, tf, rel, src_id in cur.execute(
            "SELECT variant_form, target_headword, relation_type, source_id FROM variants ORDER BY variant_form ASC, target_headword ASC, relation_type ASC"
        ):
            r_code = VARIANT_REL_CODE.get(rel, "x")
            s_idx = source_idx_map.get(src_id, -1)
            key = (vf, tf, r_code, s_idx)
            if key in seen_vp:
                continue
            seen_vp.add(key)
            variants_map[vf].append([tf, r_code, s_idx])
            variant_pairs += 1

    # Load Schema v2 idiom patterns + anchor index
    patterns_obj: dict[str, list] = {}
    anchors_obj: dict[str, list[int]] = defaultdict(list)
    pattern_type_counts: Counter[str] = Counter()
    separable_patterns = 0
    passive_patterns = 0

    for (
        pattern_id,
        norm,
        tokens_json,
        token_roles_json,
        max_span,
        slot_after_index,
        is_separable,
        allows_passive,
        article_mode,
        pattern_type,
    ) in cur.execute(
        """
        SELECT pattern_id, normalized_headword, tokens_json, token_roles_json,
               max_span, slot_after_index, is_separable, allows_passive,
               article_mode, pattern_type
        FROM idiom_patterns
        ORDER BY pattern_id ASC
        """
    ):
        tokens = json.loads(tokens_json)
        roles = json.loads(token_roles_json) if token_roles_json else []
        role_str = "".join(ROLE_CODE.get(r, "f") for r in roles)
        flags = (1 if is_separable else 0) | (2 if allows_passive else 0)
        am = ARTICLE_MODE_CODE.get(article_mode, "f")
        pt = PATTERN_TYPE_CODE.get(pattern_type, "u")
        patterns_obj[str(pattern_id)] = [
            norm,
            tokens,
            role_str,
            int(max_span),
            int(slot_after_index),
            flags,
            am,
            pt,
        ]
        pattern_type_counts[pattern_type] += 1
        if is_separable:
            separable_patterns += 1
        if allows_passive:
            passive_patterns += 1

    for anchor_token, pattern_id in cur.execute(
        "SELECT anchor_token, pattern_id FROM idiom_token_index ORDER BY anchor_token ASC, pattern_id ASC"
    ):
        anchors_obj[anchor_token].append(int(pattern_id))

    con.close()

    # Write output files atomically
    out_dir.mkdir(parents=True, exist_ok=True)
    # Remove stale shard files if any
    for old_f in out_dir.glob("*.json"):
        old_f.unlink()

    shard_meta: dict[str, dict] = {}
    grand_raw = 0
    grand_gz = 0
    digest_parts: list[str] = []

    ordered_keys = ["_"] + [chr(c) for c in range(ord("a"), ord("z") + 1)]
    for sk in ordered_keys:
        data = shards.get(sk, {})
        raw = compact_json_bytes(data)
        gz = gz_size(raw)
        sha = sha256_bytes(raw)
        (out_dir / f"{sk}.json").write_bytes(raw)
        shard_meta[sk] = {"raw": len(raw), "gz": gz, "count": len(data), "sha256": sha}
        grand_raw += len(raw)
        grand_gz += gz
        digest_parts.append(f"{sk}:{sha}")

    inf_raw = compact_json_bytes(dict(inflections))
    inf_gz = gz_size(inf_raw)
    inf_sha = sha256_bytes(inf_raw)
    (out_dir / "inflections.json").write_bytes(inf_raw)
    grand_raw += len(inf_raw)
    grand_gz += inf_gz
    digest_parts.append(f"inflections:{inf_sha}")

    idioms_payload = {
        "schemaVersion": 2,
        "p": patterns_obj,
        "i": dict(anchors_obj),
    }
    idm_raw = compact_json_bytes(idioms_payload)
    idm_gz = gz_size(idm_raw)
    idm_sha = sha256_bytes(idm_raw)
    (out_dir / "idioms.json").write_bytes(idm_raw)
    grand_raw += len(idm_raw)
    grand_gz += idm_gz
    digest_parts.append(f"idioms:{idm_sha}")

    variants_payload = {
        "schemaVersion": 1,
        "r": VARIANT_REL_CODE,
        "v": dict(variants_map),
    }
    var_raw = compact_json_bytes(variants_payload)
    var_gz = gz_size(var_raw)
    var_sha = sha256_bytes(var_raw)
    (out_dir / "variants.json").write_bytes(var_raw)
    grand_raw += len(var_raw)
    grand_gz += var_gz
    digest_parts.append(f"variants:{var_sha}")

    combined_hash = sha256_bytes("|".join(digest_parts).encode("utf-8"))[:10]
    build_date = meta_kv.get("build_date") or datetime.date.today().isoformat()

    license_files: list[str] = []
    if licenses_dir and licenses_dir.exists():
        license_files = sorted(p.name for p in licenses_dir.iterdir() if p.is_file())

    rev = meta_kv.get("dict_revision", "2.0")
    ver_prefix = f"{rev}.0" if rev.count(".") == 1 else rev

    redirect_audit = None
    if meta_kv.get("redirect_audit_json"):
        try:
            redirect_audit = json.loads(meta_kv["redirect_audit_json"])
        except Exception:
            redirect_audit = None
    meta_kv_clean = {k: v for k, v in meta_kv.items() if k != "redirect_audit_json"}

    meta = {
        "schemaVersion": 2,
        "version": f"{ver_prefix}-{combined_hash}",
        "builtAt": build_date,
        "contentDigest": combined_hash,
        "sourceOrder": source_order,
        "sources": sources_meta,
        "totals": {
            "entries": total_entries,
            "singleWords": single_words,
            "multiWordEntries": multi_word_entries,
            "idiomEntries": multi_word_entries,
            "idiomsClassified": idioms_classified,
            "senses": total_senses,
            "inflectionForms": len(inflections),
            "inflectionPairs": inflection_pairs,
            "variantForms": len(variants_map),
            "variantPairs": variant_pairs,
            "idiomPatterns": len(patterns_obj),
            "idiomAnchors": len(anchors_obj),
            "separablePatterns": separable_patterns,
            "passivePatterns": passive_patterns,
            "entriesWithIpa": entries_with_ipa,
            "rawIpaEntries": int(meta_kv.get("ipa_count", "0")),
        },
        "entryKindBreakdown": dict(sorted(entry_kind_counts.items())),
        "patternTypeBreakdown": dict(sorted(pattern_type_counts.items())),
        "redirectAudit": redirect_audit,
        "metaKv": meta_kv_clean,
        "licenseFiles": license_files,
        "shards": shard_meta,
        "aux": {
            "inflections": {"raw": len(inf_raw), "gz": inf_gz, "sha256": inf_sha},
            "idioms": {"raw": len(idm_raw), "gz": idm_gz, "sha256": idm_sha},
            "variants": {"raw": len(var_raw), "gz": var_gz, "sha256": var_sha},
        },
        "grandTotalRaw": grand_raw,
        "grandTotalGz": grand_gz,
    }

    (out_dir / "meta.json").write_bytes(json.dumps(meta, ensure_ascii=False, indent=2).encode("utf-8"))
    print(
        f"Exported Web dict v2 ({meta['version']}): {total_entries} entries, "
        f"{total_senses} senses, {inflection_pairs} inflection pairs, "
        f"{variant_pairs} variant pairs ({len(variants_map)} forms), "
        f"{len(patterns_obj)} idiom patterns, raw={grand_raw/1e6:.2f}MB, gz={grand_gz/1e6:.2f}MB"
    )
    return meta


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, default=repo_root / "public" / "dict")
    ap.add_argument("--licenses-dir", type=Path, default=repo_root / "licenses")
    args = ap.parse_args()
    export_web_dict(args.db, args.out_dir, args.licenses_dir)


if __name__ == "__main__":
    main()
