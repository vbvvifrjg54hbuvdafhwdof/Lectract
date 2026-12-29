#!/usr/bin/env python3
"""
Validate Web dictionary JSON shards (public/dict/*) for integrity, SHA-256
checksums, Schema v2 structure, and count reconciliation.

Exits non-zero on any failure so CI stops before deploying broken assets.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fail(msg: str) -> None:
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def validate_web_dict(dict_dir: Path) -> None:
    meta_path = dict_dir / "meta.json"
    if not meta_path.exists():
        fail(f"Missing {meta_path}")

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    if meta.get("schemaVersion") != 2:
        fail(f"Expected schemaVersion 2, got {meta.get('schemaVersion')}")

    shards_meta = meta.get("shards", {})
    expected_shards = ["_"] + [chr(c) for c in range(ord("a"), ord("z") + 1)]
    for sk in expected_shards:
        if sk not in shards_meta:
            fail(f"meta.json missing shard entry: {sk}")

    total_entries = 0
    total_senses = 0
    kind_counts = Counter()
    code_to_kind = {
        "s": "single_word",
        "p": "phrasal_verb",
        "i": "idiom",
        "e": "fixed_expression",
        "c": "compound",
        "t": "technical_term",
        "r": "proper_noun",
        "u": "multi_word_unknown",
    }

    digest_parts: list[str] = []
    for sk in expected_shards:
        info = shards_meta[sk]
        path = dict_dir / f"{sk}.json"
        if not path.exists():
            fail(f"Missing shard file: {path}")
        raw = path.read_bytes()
        if len(raw) != info["raw"]:
            fail(f"Shard {sk}.json byte length mismatch: actual={len(raw)} meta={info['raw']}")
        sha = sha256_bytes(raw)
        if sha != info["sha256"]:
            fail(f"Shard {sk}.json SHA-256 mismatch: actual={sha} meta={info['sha256']}")
        digest_parts.append(f"{sk}:{sha}")

        data = json.loads(raw.decode("utf-8"))
        if len(data) != info["count"]:
            fail(f"Shard {sk}.json count mismatch: actual={len(data)} meta={info['count']}")
        for norm, tup in data.items():
            if not norm or not isinstance(tup, list) or len(tup) < 6:
                fail(f"Shard {sk}.json malformed entry for key={norm!r}")
            headword, _ipa, _pos, _is_idiom, senses, kind_code = tup[:6]
            if not headword:
                fail(f"Shard {sk}.json empty headword for key={norm!r}")
            if not isinstance(senses, list) or len(senses) == 0:
                fail(f"Shard {sk}.json entry has zero senses: {norm!r}")
            total_entries += 1
            total_senses += len(senses)
            kind_counts[code_to_kind.get(kind_code, "multi_word_unknown")] += 1

    if total_entries != meta["totals"]["entries"]:
        fail(f"Total entries mismatch: actual={total_entries} meta={meta['totals']['entries']}")
    if total_senses != meta["totals"]["senses"]:
        fail(f"Total senses mismatch: actual={total_senses} meta={meta['totals']['senses']}")

    # Validate inflections.json
    inf_info = meta["aux"]["inflections"]
    inf_path = dict_dir / "inflections.json"
    if not inf_path.exists():
        fail(f"Missing {inf_path}")
    inf_raw = inf_path.read_bytes()
    if len(inf_raw) != inf_info["raw"]:
        fail(f"inflections.json size mismatch: {len(inf_raw)} != {inf_info['raw']}")
    inf_sha = sha256_bytes(inf_raw)
    if inf_sha != inf_info["sha256"]:
        fail(f"inflections.json SHA-256 mismatch: {inf_sha} != {inf_info['sha256']}")
    digest_parts.append(f"inflections:{inf_sha}")
    inf_data = json.loads(inf_raw.decode("utf-8"))
    inf_pairs = sum(len(v) for v in inf_data.values())
    if len(inf_data) != meta["totals"]["inflectionForms"]:
        fail("inflections form count mismatch")
    if inf_pairs != meta["totals"]["inflectionPairs"]:
        fail(f"inflections pair count mismatch: {inf_pairs} != {meta['totals']['inflectionPairs']}")

    # Validate idioms.json
    idm_info = meta["aux"]["idioms"]
    idm_path = dict_dir / "idioms.json"
    if not idm_path.exists():
        fail(f"Missing {idm_path}")
    idm_raw = idm_path.read_bytes()
    if len(idm_raw) != idm_info["raw"]:
        fail(f"idioms.json size mismatch: {len(idm_raw)} != {idm_info['raw']}")
    idm_sha = sha256_bytes(idm_raw)
    if idm_sha != idm_info["sha256"]:
        fail(f"idioms.json SHA-256 mismatch: {idm_sha} != {idm_info['sha256']}")
    digest_parts.append(f"idioms:{idm_sha}")
    idm_data = json.loads(idm_raw.decode("utf-8"))
    if idm_data.get("schemaVersion") != 2:
        fail("idioms.json missing schemaVersion=2")
    patterns = idm_data.get("p", {})
    anchors = idm_data.get("i", {})
    if len(patterns) != meta["totals"]["idiomPatterns"]:
        fail(f"idiomPatterns count mismatch: {len(patterns)} != {meta['totals']['idiomPatterns']}")
    if len(anchors) != meta["totals"]["idiomAnchors"]:
        fail(f"idiomAnchors count mismatch: {len(anchors)} != {meta['totals']['idiomAnchors']}")

    for pid, pat in list(patterns.items())[:500]:
        if not isinstance(pat, list) or len(pat) != 8:
            fail(f"Malformed v2 idiom pattern {pid}: {pat!r}")

    # Validate variants.json (if present in aux)
    var_forms = 0
    var_pairs = 0
    if "variants" in meta.get("aux", {}):
        var_info = meta["aux"]["variants"]
        var_path = dict_dir / "variants.json"
        if not var_path.exists():
            fail(f"Missing {var_path}")
        var_raw = var_path.read_bytes()
        if len(var_raw) != var_info["raw"]:
            fail(f"variants.json size mismatch: {len(var_raw)} != {var_info['raw']}")
        var_sha = sha256_bytes(var_raw)
        if var_sha != var_info["sha256"]:
            fail(f"variants.json SHA-256 mismatch: {var_sha} != {var_info['sha256']}")
        digest_parts.append(f"variants:{var_sha}")
        var_data = json.loads(var_raw.decode("utf-8"))
        v_map = var_data.get("v", {})
        var_forms = len(v_map)
        var_pairs = sum(len(v) for v in v_map.values())
        if var_forms != meta["totals"].get("variantForms"):
            fail(f"variants form count mismatch: {var_forms} != {meta['totals'].get('variantForms')}")
        if var_pairs != meta["totals"].get("variantPairs"):
            fail(f"variants pair count mismatch: {var_pairs} != {meta['totals'].get('variantPairs')}")

    # Verify contentDigest matches combined SHA-256
    expected_digest = sha256_bytes("|".join(digest_parts).encode("utf-8"))[:10]
    if meta.get("contentDigest") != expected_digest:
        fail(f"contentDigest mismatch: actual={expected_digest} meta={meta.get('contentDigest')}")

    # Verify entryKindBreakdown reconciliation
    if dict(sorted(kind_counts.items())) != meta.get("entryKindBreakdown"):
        fail("entryKindBreakdown does not reconcile with shard entries")

    # Verify license files referenced by meta exist in public/licenses
    licenses_dir = dict_dir.parent / "licenses"
    for lf in meta.get("licenseFiles", []):
        if not (licenses_dir / lf).exists():
            fail(f"Missing public license file: {licenses_dir / lf}")

    print(
        f"OK: Web dict v2 valid ({meta['version']})\n"
        f"  entries={total_entries}, senses={total_senses}, "
        f"inflectionForms={len(inf_data)}, inflectionPairs={inf_pairs}, "
        f"variantForms={var_forms}, variantPairs={var_pairs}, "
        f"idiomPatterns={len(patterns)}, idiomAnchors={len(anchors)}, "
        f"entriesWithIpa={meta['totals']['entriesWithIpa']}, "
        f"grandTotalRaw={meta['grandTotalRaw']}, grandTotalGz={meta['grandTotalGz']}"
    )


def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser()
    ap.add_argument("--dict-dir", type=Path, default=repo_root / "public" / "dict")
    args = ap.parse_args()
    validate_web_dict(args.dict_dir)


if __name__ == "__main__":
    main()
