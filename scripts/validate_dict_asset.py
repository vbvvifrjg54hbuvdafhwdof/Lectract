#!/usr/bin/env python3
"""
Lextract 内蔵辞書アセット検証スクリプト (Gradle preBuild / CLI 共通)

検証項目:
1. 辞書ファイル存在確認 & 0バイト拒否
2. dictionary_metadata.json とのファイルサイズ完全一致
3. SHA-256 ハッシュ完全一致
4. SQLite ヘッダーマジックバイト確認
5. PRAGMA integrity_check == 'ok'
6. 必須テーブル & 必須インデックスの存在確認
7. メタデータ (dict_meta / dictionary_metadata.json) と実収録件数の照合
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
ANDROID_DIR = SCRIPT_DIR.parent
DEFAULT_DB = ANDROID_DIR / "app" / "src" / "main" / "assets" / "lextract_dict.db"
DEFAULT_META = ANDROID_DIR / "app" / "src" / "main" / "assets" / "dictionary_metadata.json"

SQLITE_MAGIC = b"SQLite format 3\x00"

REQUIRED_TABLES = {
    "dict_meta",
    "dictionary_sources",
    "dictionary_entries",
    "dictionary_senses",
    "inflections",
    "idiom_patterns",
    "idiom_token_index",
}

REQUIRED_INDEXES = {
    "idx_senses_entry_order",
    "idx_inflections_form",
    "idx_idiom_anchor",
    "idx_entries_is_idiom",
}

MIN_REASONABLE_SIZE_BYTES = 10_000_000  # 10MB未満は明らかに異常（空/破損）


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def validate(db_path: Path, meta_path: Path) -> list[str]:
    errors: list[str] = []

    if not meta_path.exists():
        return [f"Metadata file missing: {meta_path}"]
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except Exception as exc:
        return [f"Metadata JSON parse failed: {exc}"]

    if not db_path.exists():
        return [f"Dictionary DB missing: {db_path}"]

    actual_size = db_path.stat().st_size
    if actual_size == 0:
        return [f"Dictionary DB is 0 bytes (empty): {db_path}"]
    if actual_size < MIN_REASONABLE_SIZE_BYTES:
        errors.append(f"Dictionary DB suspiciously small: {actual_size} bytes (< {MIN_REASONABLE_SIZE_BYTES})")

    expected_size = int(meta.get("dbSizeBytes", -1))
    if expected_size != actual_size:
        errors.append(f"DB size mismatch: actual={actual_size} expected={expected_size}")

    with open(db_path, "rb") as f:
        magic = f.read(16)
    if magic != SQLITE_MAGIC:
        return errors + [f"Invalid SQLite header magic bytes: {magic!r}"]

    actual_sha = sha256_file(db_path)
    expected_sha = str(meta.get("dbSha256", "")).strip().lower()
    if not expected_sha or actual_sha.lower() != expected_sha:
        errors.append(f"DB SHA-256 mismatch: actual={actual_sha} expected={expected_sha}")

    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        cur = conn.cursor()

        integrity = [r[0] for r in cur.execute("PRAGMA integrity_check").fetchall()]
        if integrity != ["ok"]:
            errors.append(f"SQLite integrity_check failed: {integrity}")

        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        missing_tables = sorted(REQUIRED_TABLES - tables)
        if missing_tables:
            errors.append(f"Missing required tables: {missing_tables}")

        indexes = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='index'").fetchall()}
        missing_indexes = sorted(REQUIRED_INDEXES - indexes)
        if missing_indexes:
            errors.append(f"Missing required indexes: {missing_indexes}")

        if not missing_tables:
            db_meta = dict(cur.execute("SELECT key, value FROM dict_meta").fetchall())
            actual_counts = {
                "entries": cur.execute("SELECT COUNT(*) FROM dictionary_entries").fetchone()[0],
                "senses": cur.execute("SELECT COUNT(*) FROM dictionary_senses").fetchone()[0],
                "inflections": cur.execute("SELECT COUNT(*) FROM inflections").fetchone()[0],
                "idiomPatterns": cur.execute("SELECT COUNT(*) FROM idiom_patterns").fetchone()[0],
                "sources": cur.execute("SELECT COUNT(*) FROM dictionary_sources").fetchone()[0],
            }
            if actual_counts["sources"] < 1:
                errors.append("dictionary_sources table is empty")
            for k in ("entries", "senses", "inflections", "idiomPatterns"):
                if actual_counts[k] <= 0:
                    errors.append(f"Table count is zero for {k}")

            totals = meta.get("totals", {})
            for meta_key, actual_val in (
                ("entries", actual_counts["entries"]),
                ("senses", actual_counts["senses"]),
                ("inflections", actual_counts["inflections"]),
                ("idiomPatterns", actual_counts["idiomPatterns"]),
            ):
                if meta_key in totals and int(totals[meta_key]) != actual_val:
                    errors.append(f"Metadata count mismatch [{meta_key}]: actual={actual_val} metadata={totals[meta_key]}")

            for dbm_key, actual_val in (
                ("total_entries", actual_counts["entries"]),
                ("total_senses", actual_counts["senses"]),
                ("total_inflections", actual_counts["inflections"]),
                ("total_idiom_patterns", actual_counts["idiomPatterns"]),
            ):
                if dbm_key in db_meta and int(db_meta[dbm_key]) != actual_val:
                    errors.append(f"dict_meta mismatch [{dbm_key}]: actual={actual_val} dict_meta={db_meta[dbm_key]}")

            if "schemaVersion" in meta and "schema_version" in db_meta:
                if str(meta["schemaVersion"]) != str(db_meta["schema_version"]):
                    errors.append(
                        f"Schema version mismatch: metadata={meta['schemaVersion']} dict_meta={db_meta['schema_version']}"
                    )

        conn.close()
    except Exception as exc:
        errors.append(f"SQLite validation exception: {exc}")

    return errors


def main() -> int:
    ap = argparse.ArgumentParser(description="Validate Lextract bundled dictionary SQLite asset.")
    ap.add_argument("--db", type=Path, default=DEFAULT_DB)
    ap.add_argument("--meta", type=Path, default=DEFAULT_META)
    args = ap.parse_args()

    errors = validate(args.db, args.meta)
    if errors:
        print("DICTIONARY VALIDATION FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    meta = json.loads(args.meta.read_text(encoding="utf-8"))
    print(
        f"DICTIONARY VALIDATION PASSED: {args.db} "
        f"(schema=v{meta.get('schemaVersion')}, size={meta.get('dbSizeBytes')} bytes, "
        f"entries={meta['totals']['entries']}, senses={meta['totals']['senses']}, "
        f"inflections={meta['totals']['inflections']}, patterns={meta['totals']['idiomPatterns']}, "
        f"sha256={meta.get('dbSha256')[:16]}...)"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
