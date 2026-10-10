"""Typed SQLite-backed memory store (Phase 1 of the memory roadmap).

``MemoryStoreV2`` extends the flat-file ``MemoryStore`` with a typed,
status-tracked SQLite backend:

- **SQLite is canonical.** All entries live in ``memories`` with type
  (fact/decision/constraint/pattern/preference/legacy), importance,
  confidence, status (active/dormant/archived/deprecated/pinned), and
  provenance columns.
- **MEMORY.md / USER.md become human-readable projections.** They are
  rewritten from the active entries after every mutation so the store
  stays git-trackable and human-auditable. The projection is *derived*:
  edits made directly to the files are overwritten on the next write.
  SQLite is the source of truth (invariant: "a summary can be rebuilt;
  evidence must not be silently destroyed").
- **Snapshot stays frozen** — captured at ``load_from_disk()`` time from
  the active entries, within the existing char limits. When the budget
  overflows, the least-important entries drop out of the *prompt*, never
  out of the store ("big memory is not a big prompt"). Mid-session writes
  never touch the snapshot (prefix-cache invariant).
- **Migration is one-shot.** On first load, existing MEMORY.md/USER.md
  ``§``-entries import as ``type=legacy, status=active`` and the fact is
  recorded in the ``meta`` table. Nothing is deleted.

Concurrency follows the SessionDB pattern (``hermes_state.py``): one shared
connection guarded by a threading lock, ``BEGIN IMMEDIATE`` transactions,
and bounded retries with jitter for "database is locked" — safe for the
background-review daemon thread and gateway threads alike.

"""

from __future__ import annotations

import json
import logging
import random
import re
import sqlite3
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, NamedTuple, Optional, Sequence, Tuple

from tools.memory_tool import (
    ENTRY_DELIMITER,
    MemoryStore,
)
from hermes_state import apply_wal_with_fallback

logger = logging.getLogger(__name__)

# Entry types understood by the store. ``legacy`` marks pre-v2 imports.
ENTRY_TYPES = ("fact", "decision", "constraint", "pattern", "preference", "legacy")
# Statuses governing retrieval/snapshot visibility.
ENTRY_STATUSES = ("active", "dormant", "archived", "deprecated", "pinned")
# Statuses that may appear in the system-prompt snapshot and projections.
_VISIBLE_STATUSES = ("active", "pinned")
# Types whose entries carry the user's standing decisions/rules — these get
# a ``[type]`` prefix in the snapshot so the model treats them as binding.
_PREFIXED_TYPES = ("decision", "constraint")

SCHEMA_VERSION = 5

# Controlled vocabulary of memory_links.relation_type (v5). Validation lives
# in code (link()/memory tool), NOT in a SQL CHECK — a future type must not
# be blocked by an old wheel's schema. supersedes keeps its existing
# auto-written semantics (supersede/deprecate); the other two are created
# only by an explicit memory(action='link') call.
LINK_RELATION_TYPES = {
    "supersedes": "new entry replaces the old one (auto-written by supersede/deprecate)",
    "rejected_in_favor_of": "rejected alternative -> winning decision (reason REQUIRED)",
    "derived_from": "decision/fact derived from another entry",
}

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL DEFAULT 'memory',
    type TEXT NOT NULL DEFAULT 'fact',
    content TEXT NOT NULL,
    importance REAL NOT NULL DEFAULT 0.5,
    confidence REAL NOT NULL DEFAULT 0.7,
    status TEXT NOT NULL DEFAULT 'active',
    project TEXT,
    source_session TEXT,
    deprecate_reason TEXT,
    written_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_accessed_at TEXT,
    access_count INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_memories_target_status
    ON memories(target, status);
CREATE INDEX IF NOT EXISTS idx_memories_type
    ON memories(type);

-- Provenance/structural graph (v4): every edge must point at two EXISTING
-- memories by full UUID. The 2026-08-30 live audit found all 14 historical
-- rows carrying 8-char display ids instead of UUIDs — invisible to every
-- JOIN and unprotected (no FK) at write time. FK + CHECK now make that
-- class of corruption unrepresentable; the v3→v4 migration restores the
-- historical rows.
CREATE TABLE IF NOT EXISTS memory_links (
    source_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    relation_type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    reason TEXT,
    PRIMARY KEY (source_id, target_id, relation_type),
    FOREIGN KEY (source_id) REFERENCES memories(id) ON DELETE CASCADE,
    FOREIGN KEY (target_id) REFERENCES memories(id) ON DELETE CASCADE,
    CHECK (source_id <> target_id)
);

-- Recall-audit log (Phase-4 P3): one row per memory recall, written by the
-- orchestrator (channel='auto-pack') and the explicit read (channel=
-- 'memory-read'). Feeds `hermes memory report`; volume is tiny (hundreds of
-- rows/month). "channel" — "trigger" is a reserved word in SQLite.
CREATE TABLE IF NOT EXISTS memory_recall_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    channel TEXT NOT NULL,
    intent TEXT,
    query_stems TEXT,
    candidates_before_score INTEGER NOT NULL DEFAULT 0,
    candidates_after_score INTEGER NOT NULL DEFAULT 0,
    outcome_nonempty INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_memory_recall_log_ts ON memory_recall_log(ts);

-- Alias cache (Phase-4 P2): query-expansion synonyms. The SOURCE OF TRUTH
-- is `memory.aliases` in config.yaml; this table is a materialized cache
-- (rebuilt wholesale by set_alias_cache) kept for observability and SQL
-- access. Search-only: aliases never mutate stored entries.
CREATE TABLE IF NOT EXISTS memory_aliases (
    term TEXT NOT NULL,
    alias TEXT NOT NULL,
    PRIMARY KEY (term, alias)
);

CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

# FTS5 index over entry content, kept in sync by triggers (same shape as
# plugins/memory/holographic/store.py). The index stores е-folded content:
# Russian is written with both ё and е, and for FTS5 «велотренажёр» and
# «велотренажер» are different tokens — folding at INDEX time plus folding
# at QUERY time (see _fold_yo) closes the whole class (P7). The
# ``memories.content`` column itself stays verbatim. Triggers are
# DROP+CREATE (not IF NOT EXISTS) so a schema update replaces old bodies.
_FTS_SQL_CREATE_ONLY = """
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    content,
    content=memories,
    content_rowid=rowid
);
"""

_FTS_SQL = _FTS_SQL_CREATE_ONLY + """
DROP TRIGGER IF EXISTS memories_fts_ai;
CREATE TRIGGER memories_fts_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content)
    VALUES (new.rowid, replace(replace(new.content, 'ё', 'е'), 'Ё', 'Е'));
END;
DROP TRIGGER IF EXISTS memories_fts_ad;
CREATE TRIGGER memories_fts_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content)
    VALUES ('delete', old.rowid, replace(replace(old.content, 'ё', 'е'), 'Ё', 'Е'));
END;
DROP TRIGGER IF EXISTS memories_fts_au;
CREATE TRIGGER memories_fts_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content)
    VALUES ('delete', old.rowid, replace(replace(old.content, 'ё', 'е'), 'Ё', 'Е'));
    INSERT INTO memories_fts(rowid, content)
    VALUES (new.rowid, replace(replace(new.content, 'ё', 'е'), 'Ё', 'Е'));
END;
"""

# Bounded retry for SQLite "database is locked" (SessionDB pattern — jitter
# breaks the convoy effect of the built-in busy handler).
_WRITE_MAX_RETRIES = 15
_WRITE_RETRY_BASE_DELAY = 0.020
_WRITE_RETRY_JITTER = 0.130
_LOCKED_MARKERS = ("locked", "busy")


def _now() -> str:
    """UTC timestamp in ISO-8601 (consistent, sortable, timezone-aware)."""
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _fts_quote(query: str) -> str:
    """Escape a raw query into a safe FTS5 MATCH phrase.

    Wraps the query in double quotes and doubles any embedded quotes —
    FTS5's standard escaping — so arbitrary user text is treated as a
    literal phrase instead of FTS query syntax.
    """
    escaped = query.replace('"', '""')
    return f'"{escaped}"'


def _fold_yo(text: str) -> str:
    """е-fold text for the SEARCH layer only (P7).

    Russian is routinely written with ё replaced by е, and for lexical
    search «велотренажёр»/«велотренажер» are different words. Fold ё→е on
    BOTH sides (query terms here, indexed content via the FTS triggers) so
    either spelling matches either. Stored entries stay verbatim — this
    fold must never leak into ``memories.content`` or the projections.
    Keep in sync with the twin in agent/memory_orchestrator.py (kept local
    there so the orchestrator stays store-agnostic).
    """
    return (text or "").replace("ё", "е").replace("Ё", "Е")


# Word-split + crude stemming for orchestrator token search (recall-
# oriented). Russian/English inflection mostly lives in the word tail, so
# searching by a truncated prefix stem (FTS5 `stem*` / LIKE '%stem%')
# bridges сервера/сервером/серверу, зависимости/зависимостей and the like.
# Known limit: fleeting vowels (ветки/веток share only «вет») need a real
# stemmer — not worth the dependency at this scale.
_TOKEN_SPLIT_RE = re.compile(r"[^\w]+", re.UNICODE)
_TOKEN_SEARCH_MAX = 8
_TOKEN_MIN_STEM = 4
# Short domain terms (vpn/vps/dns/kvm/fts/мчд) are shorter than the stem
# minimum and used to be dropped outright — the orchestrator search was
# blind to them (live incident 2026-08-19: «vpn» present in stored entries,
# «что там с vpn?» recalled zero). Exactly-3-char tokens are matched EXACTLY
# (whole token), never as prefixes: a 3-char prefix is noise (сер* hits
# сервер/серия/серый). Function words of the same length are excluded so
# they cannot OR-open the search. No alias dictionary is required for this
# path to work (Gap B′ is a retrieval bug, not a synonymy gap).
_TOKEN_EXACT_LEN = 3
_EXACT_STOPWORDS = frozenset({
    "все", "всё", "где", "для", "его", "ещё", "как", "кто", "или", "над",
    "она", "они", "под", "при", "там", "тут", "чем", "что", "эта", "эти",
    "and", "are", "but", "can", "for", "had", "has", "its", "not", "off",
    "our", "out", "per", "the", "via", "was", "you",
})


def _query_exact_terms(query: str) -> List[str]:
    """Distinct lowercase 3-char tokens for exact (whole-token) matching.

    Complements :func:`_query_stems`: short domain terms stay searchable
    without stemming (which would both truncate them into noise and, before
    this, discard them entirely).
    """
    seen: set = set()
    out: List[str] = []
    for token in _TOKEN_SPLIT_RE.split(query or ""):
        token = token.lower()
        if len(token) != _TOKEN_EXACT_LEN or token in _EXACT_STOPWORDS:
            continue
        if token in seen:
            continue
        seen.add(token)
        out.append(token)
        if len(out) >= _TOKEN_SEARCH_MAX:
            break
    return out


def _query_stems(query: str) -> List[str]:
    """Distinct prefix stems of query words (len>=4, capped, ordered)."""
    seen: set = set()
    out: List[str] = []
    for token in _TOKEN_SPLIT_RE.split(query or ""):
        token = token.lower()
        if len(token) < _TOKEN_MIN_STEM:
            continue
        stem = token[: max(_TOKEN_MIN_STEM, len(token) - 3)]
        if stem in seen:
            continue
        seen.add(stem)
        out.append(stem)
        if len(out) >= _TOKEN_SEARCH_MAX:
            break
    return out


# ---------------------------------------------------------------------------
# NormalizedQuery (Gate 1 §4.2): ONE immutable normalization shared by
# candidate generation and the relevance scorer. The pre-Gate-1 defect:
# recall_candidates searched with stems/aliases while score_candidate
# re-tokenized the raw query differently — a candidate could be FOUND by one
# normalizer and scored relevance=0 by the other.
# ---------------------------------------------------------------------------

# Query stems that never count as concepts (ranking glue, not meaning).
_CONCEPT_STOP_STEMS = frozenset({
    "как", "что", "это", "для", "како", "котор", "если", "или",
    "the", "this", "that", "with", "for", "and", "not", "but", "how",
    "что-",
})


@dataclass(frozen=True)
class NormalizedQuery:
    """One query, normalized once: concepts, exact terms, phrases, aliases.

    ``concepts`` are distinct query stems (stop-stems removed) plus short
    domain exact terms — the denominator of ``matched_term_ratio``.
    ``expansions`` maps a concept stem to alias-expanded stems (matching any
    of them credits the concept). ``phrases`` are folded multi-word query
    fragments used for the highest match class.
    """

    raw: str
    concepts: Tuple[str, ...]
    exact_terms: Tuple[str, ...]
    phrases: Tuple[str, ...]
    expansions: Tuple[Tuple[str, Tuple[str, ...]], ...] = ()
    alias_version: str = ""

    @property
    def search_stems(self) -> List[str]:
        """All stems for FTS/LIKE OR-matching: concepts + expansions."""
        out = list(self.concepts)
        for _stem, exps in self.expansions:
            out.extend(exps)
        return list(dict.fromkeys(out))


def match_normalized(nq: NormalizedQuery, content: str) -> Tuple[int, float]:
    """Relevance-dominant match of a NormalizedQuery against one content.

    Returns ``(match_class, matched_term_ratio)``:

    * 3 — an exact query phrase (or alias phrase) appears verbatim;
    * 2 — every concept matched (phrase-level agreement);
    * 1 — at least one concept matched;
    * 0 — nothing matched (the candidate is not admitted to the pack).

    A concept matches when a folded content token starts with the concept
    stem (prefix semantics — the same contract the FTS ``stem*`` search uses),
    the token equals an exact short term, or any alias expansion matches.
    ``matched_term_ratio`` is matched/concepts; an empty concept set means
    "no query recall" and returns class 0, never ratio 1.
    """
    folded = _fold_yo((content or "").lower())
    tokens = [t for t in _TOKEN_SPLIT_RE.split(folded) if t]
    token_set = set(tokens)

    def concept_matched(stem: str, exps: Tuple[str, ...]) -> bool:
        if len(stem) == _TOKEN_EXACT_LEN:
            if stem in token_set:
                return True
        else:
            for t in tokens:
                if t.startswith(stem) or stem.startswith(t) and len(t) >= _TOKEN_MIN_STEM:
                    return True
        for exp in exps:
            if len(exp) == _TOKEN_EXACT_LEN:
                if exp in token_set:
                    return True
            else:
                for t in tokens:
                    if t.startswith(exp):
                        return True
        return False

    if not nq.concepts:
        return 0, 0.0
    matched = 0
    exact_concepts = set(nq.exact_terms)
    for stem, exps in nq.expansions:
        if concept_matched(stem, exps):
            matched += 1
    # Concepts without an expansion entry match against themselves.
    expansion_stems = {s for s, _ in nq.expansions}
    for stem in nq.concepts:
        if stem in expansion_stems:
            continue
        if concept_matched(stem, ()):
            matched += 1
    ratio = matched / len(nq.concepts)
    if any(p and p in folded for p in nq.phrases):
        return 3, ratio
    if matched == len(nq.concepts):
        return 2, ratio
    if matched:
        return 1, ratio
    return 0, 0.0


def _query_phrases(query: str) -> List[str]:
    """Folded 2-3 word fragments of the query (verbatim-match candidates)."""
    tokens = [
        _fold_yo(t.lower()) for t in _TOKEN_SPLIT_RE.split(query or "")
        if len(t) >= 3
    ]
    phrases: List[str] = []
    for n in (3, 2):
        for i in range(len(tokens) - n + 1):
            phrase = " ".join(tokens[i:i + n])
            if phrase not in phrases:
                phrases.append(phrase)
        if phrases:
            break  # longest available fragment class wins; don't stack sizes
    return phrases[:6]


# ---------------------------------------------------------------------------
# Choice memory / tension map (Task 2 + 2026-08-30 graph fix)
# ---------------------------------------------------------------------------

# The binding types whose entries are "standing choices": they can contradict
# each other, and the trajectory (what was decided before, why it changed) is
# the valuable part (architecture-v1: «решения и причины» + «карта напряжений»).
_TENSION_TYPES = ("decision", "constraint")

# Two standing entries count as related when they share at least this many
# CONTENTFUL stems after stop-word and document-frequency filtering.
_TENSION_MIN_SHARED_WORDS = 2

# Stems appearing in more than this fraction of the standing pool are treated
# as pool glue («решение» inside a decision store) and never count as overlap.
_DF_MAX_FRACTION = 0.5

# Below this pool size document frequency is statistically meaningless — with
# 2-3 entries ANY shared stem sits in >50% of the pool, and the filter would
# delete exactly the true pairs it exists to protect.
_DF_MIN_POOL = 4

# Glue words that survive the >3-char filter but carry no pairing signal.
# Domain words that are semantically empty for THIS store's grammar
# («решение» is the type-word nearly every decision contains) are here too;
# the document-frequency filter covers the rest.
_STANDING_STOPWORDS = frozenset({
    "это", "этой", "этого", "этому", "чтобы", "когда", "тогда", "также",
    "будет", "была", "было", "были", "есть", "если", "уже", "еще", "ещё",
    "всех", "все", "всё", "там", "где", "как", "или", "при", "для", "над",
    "решение", "решения", "решению", "решением", "запись", "записи",
    "the", "this", "that", "with", "from", "have", "will", "when", "then",
    "also", "entry", "decision", "memory",
})

# Standing rule appended to the frozen memory snapshot when the store holds
# visible decision/constraint entries — the one-line driver for the atomic
# supersede protocol (2026-08-30 graph TZ: the two-step marker protocol never
# fired organically; supersede makes the change one call).
_SNAPSHOT_STANDING_RULE = (
    "Memory rule: when a decision or constraint changes, do NOT add a similar "
    "entry beside the old one — use one call "
    "memory(action=supersede, old_id=<id of the replaced entry>, content=<new "
    "decision>, reason=<why changed>). It atomically adds the new entry, "
    "deprecates the old one and writes the provenance link, so later recall "
    "shows what was decided before and why it changed."
)


def _standing_stems(content: str) -> set:
    """Contentful (>3 chars, ё-folded, stop-word-free) prefix stems.

    Same tokenizer and prefix-stem notion as the search layer, so a pairing
    matches exactly what a query could match; digits and dates never count.
    """
    out: set = set()
    for token in _TOKEN_SPLIT_RE.split((content or "").lower()):
        token = _fold_yo(token)
        if len(token) < 4 or token.isdigit():
            continue
        if token in _STANDING_STOPWORDS:
            continue
        out.add(token[: max(4, len(token) - 3)])
    return out


def _df_excluded_stems(stem_sets: List[set]) -> set:
    """Stems present in more than ``_DF_MAX_FRACTION`` of the pool.

    Disabled below ``_DF_MIN_POOL`` sets: tiny pools make every shared stem
    'frequent' by construction, and the filter would remove true pairs.
    """
    if len(stem_sets) < _DF_MIN_POOL:
        return set()
    threshold = _DF_MAX_FRACTION * len(stem_sets)
    counts: Dict[str, int] = {}
    for stems in stem_sets:
        for stem in stems:
            counts[stem] = counts.get(stem, 0) + 1
    return {stem for stem, n in counts.items() if n > threshold}


def _overlap_score(a: set, b: set) -> float:
    """Jaccard over the effective stem sets; 0.0 when disjoint."""
    union = a | b
    return (len(a & b) / len(union)) if union else 0.0


# Single case-insensitive parser for the legacy 'superseded by:' marker.
# The old code checked the marker case-insensitively but SPLIT the original
# string case-sensitively — 'Superseded by: X' passed the check and crashed
# the transaction with IndexError (2026-08-30 graph TZ).
_SUPERSEDED_BY_RE = re.compile(r"superseded\s+by\s*:\s*([^\n]+)", re.IGNORECASE)


def _tension_pairs(entries: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Pairwise overlapping ACTIVE decision/constraint entries — POSSIBLE
    tensions, with evidence.

    Deterministic (no LLM): stems → stop-words → document-frequency filter →
    ≥2 shared contentful stems → Jaccard ranking. Every pair carries the
    shared stems as evidence so a human (or the model) can reject glue-word
    pairs at a glance; callers slice for display and report the full count
    separately (a display cap must never masquerade as the total).
    Duck-safe for rows without a ``type`` (legacy stores, facts).
    """
    standing = [
        e for e in entries
        if str(e.get("type") or "") in _TENSION_TYPES
        and str(e.get("status") or "active") in ("active", "pinned")
    ]
    stem_sets = [_standing_stems(str(e.get("content") or "")) for e in standing]
    excluded = _df_excluded_stems(stem_sets)
    effective = [s - excluded for s in stem_sets]
    out: List[Dict[str, Any]] = []
    for i in range(len(standing)):
        for j in range(i + 1, len(standing)):
            shared = effective[i] & effective[j]
            if len(shared) < _TENSION_MIN_SHARED_WORDS:
                continue
            a, b = standing[i], standing[j]
            out.append({
                "entries": [
                    {
                        "id": a.get("id"), "type": a.get("type"), "status": a.get("status", "active"),
                        "created_at": a.get("created_at"), "content": str(a.get("content") or "")[:160],
                    },
                    {
                        "id": b.get("id"), "type": b.get("type"), "status": b.get("status", "active"),
                        "created_at": b.get("created_at"), "content": str(b.get("content") or "")[:160],
                    },
                ],
                "shared_terms": sorted(shared)[:8],
                "score": round(_overlap_score(effective[i], effective[j]), 3),
                "note": (
                    "Two active " + str(a.get("type")) + " entries overlap on "
                    + ", ".join(sorted(shared)[:4])
                    + " — one may supersede the other. Review the evidence; if true, "
                    "link them with memory(action=supersede, old_id=<stale id>, "
                    "content=<current decision>, reason=<why>)."
                ),
            })
    out.sort(key=lambda p: (-p["score"], str(p["entries"][0].get("created_at") or "")))
    return out


class MemoryStoreV2(MemoryStore):
    """Typed SQLite memory store; drop-in duck-type replacement for MemoryStore.

    Inherits the flat-file store's public surface (``load_from_disk``,
    ``add``/``replace``/``remove``, ``format_for_system_prompt``) so every
    existing consumer (system_prompt.py, background_review.py, turn_context,
    CLI mixins, ...) keeps working unchanged. Overrides swap the flat-file
    *source of truth* for SQLite while keeping MEMORY.md/USER.md as derived,
    human-readable projections.
    """

    def __init__(
        self,
        memory_char_limit: int = 2200,
        user_char_limit: int = 1375,
        db_path: Optional[Path] = None,
        recall_log_enabled: bool = True,
        standing_share: float = 0.55,
        max_entry_chars: int = 320,
    ):
        super().__init__(memory_char_limit, user_char_limit)
        # db_path defaults next to MEMORY.md (path via the parent helper so
        # tests monkeypatching tools.memory_tool.get_memory_dir cover both).
        self._db_path = Path(db_path) if db_path else (
            self._path_for("memory").parent / "memory.db"
        )
        self._db_lock = threading.Lock()
        self._conn: Optional[sqlite3.Connection] = None
        # Recall-audit gate (memory.recall_log.enabled) — single switch for
        # both channels; the store is the one place that knows it.
        self._recall_log_enabled = bool(recall_log_enabled)
        # Snapshot residency policy (Gate 1 §4.3): the share of the
        # post-lane-1 remainder that starts reserved for standing rows
        # (decisions/preferences), and the per-entry bounded snippet size.
        # Frozen policy numbers — tune only with a replay on a real DB copy.
        self._standing_share = min(0.9, max(0.1, float(standing_share)))
        self._max_entry_chars = max(80, int(max_entry_chars))
        # Per-target lane-overflow report (lane 1 physically cannot fit the
        # whole budget); surfaced for reports — never mutates the DB.
        self._snapshot_lane_overflow: Dict[str, Optional[List[str]]] = {}
        # Query-expansion aliases (Phase-4 P2): {term: [aliases]}. In-memory
        # working copy — config (memory.aliases) is the source of truth, the
        # memory_aliases table is a cache; load_from_disk reads the cache so
        # a store built without an explicit map still expands, and
        # set_alias_cache (agent init, from config) overrides + rewrites it.
        self._alias_map: Dict[str, Tuple[str, ...]] = {}
        # Contents of the entries currently included in the frozen prompt
        # snapshot (per target, original content strings) — the Phase-2
        # orchestrator dedupes its per-turn context pack against this set.
        self._snapshot_entry_contents: Dict[str, set] = {"memory": set(), "user": set()}

    # ------------------------------------------------------------------
    # SQLite plumbing (SessionDB pattern)
    # ------------------------------------------------------------------

    def _connect(self) -> sqlite3.Connection:
        if self._conn is not None:
            return self._conn
        self._db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(
            str(self._db_path),
            check_same_thread=False,  # one connection, many threads (lock below)
            timeout=1.0,
            isolation_level=None,    # explicit BEGIN IMMEDIATE transactions
        )
        conn.row_factory = sqlite3.Row
        apply_wal_with_fallback(conn, db_label="memory.db")
        conn.execute("PRAGMA foreign_keys=ON")
        # Unicode-aware LOWER: SQLite's built-in LOWER()/LIKE case folding
        # covers ASCII only, so Cyrillic searches like '%отвечаем%' would
        # miss 'Отвечаем'. Registered per-connection; used by ulower().
        conn.create_function(
            "ulower", 1,
            lambda s: s.lower() if isinstance(s, str) else s,
        )
        self._conn = conn
        return conn

    def _init_schema(self, conn: sqlite3.Connection) -> None:
        conn.executescript(_SCHEMA_SQL)
        try:
            conn.executescript(_FTS_SQL)
        except sqlite3.OperationalError as exc:
            # FTS5 unavailable in this build — search falls back to LIKE.
            logger.warning("memory.db: FTS5 unavailable (%s); recall degrades to LIKE", exc)
        # Forward migrations for existing v1 databases (fresh ones get the
        # current schema from _SCHEMA_SQL and land at SCHEMA_VERSION directly).
        stored = conn.execute(
            "SELECT value FROM meta WHERE key = 'schema_version'"
        ).fetchone()
        version = int(stored["value"]) if stored else SCHEMA_VERSION
        if version < 2:
            self._migrate_v1_to_v2(conn)
        if version < 3:
            self._migrate_v2_to_v3(conn)
        if version < 4:
            self._migrate_v3_to_v4(conn)
        if version < 5 and stored is not None:
            # Живая база (не свежая): перед первым переходом на v5 — бэкап
            # файла (паттерн .bak-gate1-*). Свежие базы миграцию не проходят.
            self._backup_db_pre_migration(5)
        if version < 5:
            self._migrate_v4_to_v5(conn)
        # Monotonic schema marker (Gate 0.5 compatibility bridge): never
        # write our version over a HIGHER stored one. A future-schema DB
        # (say v5 from the Evidence Ledger) opened by this older wheel must
        # keep its marker — an unconditional overwrite would turn a routine
        # rollback into a silent version downgrade even though the v5 tables
        # physically survive. Migrations above are gated on ``version < N``,
        # so an unknown future version runs nothing.
        if stored is None or version < SCHEMA_VERSION:
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)",
                (str(SCHEMA_VERSION),),
            )
        elif version > SCHEMA_VERSION:
            logger.info(
                "memory.db: future schema v%d > supported v%d — opened "
                "read-compat, marker untouched",
                version, SCHEMA_VERSION,
            )

    @staticmethod
    def _migrate_v1_to_v2(conn: sqlite3.Connection) -> None:
        """v1 → v2: consumer-provenance column for scoped revert (Phase 3).

        Also rebuilds the FTS index: a pre-FTS database (or one whose FTS
        table was created after rows existed) leaves old rows invisible to
        stem search — the rebuild re-reads the content table.
        """
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(memories)")}
        if "written_by" not in cols:
            conn.execute("ALTER TABLE memories ADD COLUMN written_by TEXT")
        try:
            conn.execute("INSERT INTO memories_fts(memories_fts) VALUES('rebuild')")
        except sqlite3.OperationalError as exc:
            logger.debug("memory.db: FTS rebuild skipped (%s)", exc)
        logger.info("memory.db: migrated schema v1 → v2 (written_by column)")

    @staticmethod
    def _migrate_v2_to_v3(conn: sqlite3.Connection) -> None:
        """v2 → v3: rebuild the FTS index with е-folded content (P7).

        ``INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`` is NOT
        usable here: for an external-content table it re-reads
        ``memories.content`` directly, bypassing the folding triggers — the
        index ends up raw while the schema claims v3 (live incident
        2026-08-24: 21 of 47 rows stayed invisible to е-form searches; the
        explicit-recall path hid it behind its LIKE fallback). Instead, drop
        and recreate the FTS table, then bulk-insert FOLDED content straight
        from the content table — exactly what the triggers do per row. The
        ``memories.content`` column is not touched: entries stay verbatim.
        """
        try:
            conn.execute("DROP TABLE IF EXISTS memories_fts")
            conn.executescript(_FTS_SQL)  # recreate virtual table + triggers
            conn.execute(
                "INSERT INTO memories_fts(rowid, content)"
                " SELECT rowid, replace(replace(content, 'ё', 'е'), 'Ё', 'Е')"
                " FROM memories"
            )
        except sqlite3.OperationalError as exc:
            logger.debug("memory.db: folded FTS reindex skipped (%s)", exc)
        logger.info("memory.db: migrated schema v2 → v3 (е-folded FTS reindex)")

    def _backup_db_pre_migration(self, target_version: int) -> None:
        """One-file backup of a LIVE memory.db before its first v5 migration.

        Written only when no same-version backup exists yet, so repeated
        opens never pile up copies. Best-effort: a failed backup logs and
        lets the migration proceed — the v5 change is additive (one nullable
        column) and reversible by file restore.
        """
        import shutil as _shutil

        marker = f".bak-links-v{target_version}"
        try:
            if not self._db_path.exists():
                return
            existing = self._db_path.parent.glob(self._db_path.name + marker + "*")
            if any(existing):
                return
            stamp = time.strftime("%Y%m%d-%H%M%S")
            backup = self._db_path.with_name(
                self._db_path.name + marker + "-" + stamp
            )
            _shutil.copy2(self._db_path, backup)
            logger.info("memory.db: pre-v%d backup written: %s", target_version, backup.name)
        except OSError as exc:
            logger.warning("memory.db: pre-v%d backup failed (%s)", target_version, exc)

    @staticmethod
    def _migrate_v4_to_v5(conn: sqlite3.Connection) -> None:
        """v4 → v5: ``memory_links.reason`` (nullable) for typed edges.

        Idempotent: guarded by PRAGMA table_info, so a second open (or a
        partially migrated DB) adds nothing and loses nothing. Existing
        rows keep reason=NULL — supersedes edges carry their explanation in
        the deprecated entry's deprecate_reason. No data is rewritten.
        """
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(memory_links)")}
        if "reason" not in cols:
            conn.execute("ALTER TABLE memory_links ADD COLUMN reason TEXT")
            logger.info("memory.db: migrated schema v4 → v5 (memory_links.reason)")

    @staticmethod
    def _migrate_v3_to_v4(conn: sqlite3.Connection) -> None:
        """v3 → v4: rebuild ``memory_links`` with FKs and full-UUID endpoints.

        The 2026-08-30 live audit: all 14 historical edges carried 8-char
        display ids as ``source_id``/``target_id`` (a manual 21.08 backfill
        wrote short ids as real keys) — invisible to every JOIN, and the
        schema had no FK to catch it. Migration resolves each 8-char
        endpoint to the unique full UUID sharing that prefix; already-full
        ids are validated by the FK on insert. Unresolvable endpoints
        (missing or ambiguous prefix) are NOT dropped silently: each skipped
        row is recorded in ``meta['memory_links_v4_migration_issues']``.
        """
        import json as _json

        rows = conn.execute(
            "SELECT source_id, target_id, relation_type, created_at FROM memory_links"
        ).fetchall()

        def _resolve(endpoint: str):
            ep = (endpoint or "").strip()
            if len(ep) == 36:
                return ep
            if len(ep) == 8:
                hits = conn.execute(
                    "SELECT id FROM memories WHERE id LIKE ?", (ep + "%",)
                ).fetchall()
                if len(hits) == 1:
                    return hits[0]["id"]
                return None, ("ambiguous prefix" if hits else "no matching memory")
            return None, "unexpected id length"

        conn.execute("DROP TABLE memory_links")
        conn.executescript(
            "CREATE TABLE memory_links ("
            " source_id TEXT NOT NULL, target_id TEXT NOT NULL,"
            " relation_type TEXT NOT NULL, created_at TEXT NOT NULL,"
            " PRIMARY KEY (source_id, target_id, relation_type),"
            " FOREIGN KEY (source_id) REFERENCES memories(id) ON DELETE CASCADE,"
            " FOREIGN KEY (target_id) REFERENCES memories(id) ON DELETE CASCADE,"
            " CHECK (source_id <> target_id))"
        )
        issues: list = []
        kept = 0
        for r in rows:
            resolved_src = _resolve(r["source_id"])
            resolved_tgt = _resolve(r["target_id"])
            src = resolved_src if isinstance(resolved_src, str) else None
            tgt = resolved_tgt if isinstance(resolved_tgt, str) else None
            if src is None or tgt is None or src == tgt:
                why = (
                    resolved_src[1] if src is None and isinstance(resolved_src, tuple)
                    else resolved_tgt[1] if tgt is None and isinstance(resolved_tgt, tuple)
                    else "self-loop"
                )
                issues.append({
                    "source_id": r["source_id"], "target_id": r["target_id"],
                    "relation_type": r["relation_type"], "created_at": r["created_at"],
                    "reason": why,
                })
                continue
            try:
                conn.execute(
                    "INSERT INTO memory_links(source_id, target_id, relation_type, created_at)"
                    " VALUES (?,?,?,?)",
                    (src, tgt, r["relation_type"], r["created_at"]),
                )
                kept += 1
            except sqlite3.IntegrityError as exc:
                issues.append({
                    "source_id": r["source_id"], "target_id": r["target_id"],
                    "relation_type": r["relation_type"], "created_at": r["created_at"],
                    "reason": f"integrity: {exc}",
                })
        if issues:
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES"
                " ('memory_links_v4_migration_issues', ?)",
                (_json.dumps(issues, ensure_ascii=False),),
            )
            logger.warning(
                "memory.db: v4 migration kept %d/%d edges; %d unresolvable recorded in meta",
                kept, len(rows), len(issues),
            )
        logger.info(
            "memory.db: migrated schema v3 → v4 (memory_links FKs; %d edges)", kept
        )

    def _execute_write(self, fn) -> Any:
        """Run ``fn(conn)`` inside a locked BEGIN IMMEDIATE transaction.

        Retries on "database is locked" with jittered backoff so the
        background-review daemon thread and the main agent thread can
        write concurrently without long stalls.
        """
        last_exc: Optional[Exception] = None
        for _attempt in range(_WRITE_MAX_RETRIES):
            with self._db_lock:
                conn = self._connect()
                began = False
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    began = True
                    result = fn(conn)
                    conn.execute("COMMIT")
                    return result
                except sqlite3.OperationalError as exc:
                    if began:
                        try:
                            conn.execute("ROLLBACK")
                        except sqlite3.Error:
                            pass
                    if _is_locked(exc):
                        last_exc = exc
                    else:
                        raise
                except BaseException:
                    if began:
                        try:
                            conn.execute("ROLLBACK")
                        except sqlite3.Error:
                            pass
                    raise
            time.sleep(_WRITE_RETRY_BASE_DELAY + random.uniform(0.0, _WRITE_RETRY_JITTER))
        raise last_exc if last_exc else sqlite3.OperationalError(
            "memory.db write retries exhausted"
        )

    def _query(self, sql: str, params: Tuple = ()) -> List[sqlite3.Row]:
        """Read-only query under the shared lock (snapshot isolation via WAL)."""
        conn = self._connect()
        with self._db_lock:
            return list(conn.execute(sql, params).fetchall())

    def close(self) -> None:
        """Close the database connection (called on agent shutdown)."""
        with self._db_lock:
            if self._conn is not None:
                try:
                    self._conn.execute("PRAGMA wal_checkpoint(PASSIVE)")
                except sqlite3.Error:
                    pass  # best-effort
                try:
                    self._conn.close()
                except sqlite3.Error:
                    pass
                self._conn = None

    # ------------------------------------------------------------------
    # Load / migration
    # ------------------------------------------------------------------

    def load_from_disk(self):
        """Initialize SQLite, run the one-shot flat-file migration, snapshot.

        Same contract as the parent: populates the frozen
        ``_system_prompt_snapshot`` (with strict threat-scan) and the live
        entry lists used by tool responses.
        """
        conn = self._connect()
        self._init_schema(conn)
        self._migrate_legacy_files()
        self._load_alias_cache()
        self._refresh_live_state()
        self._rebuild_snapshot()

    def _load_alias_cache(self) -> None:
        """Read the alias cache table into the working map (P2).

        Only used when no config-driven map has been pushed yet —
        :meth:`set_alias_cache` remains the authority once agent init runs.
        """
        try:
            rows = self._query("SELECT term, alias FROM memory_aliases")
        except sqlite3.Error:
            return
        cache: Dict[str, list] = {}
        for r in rows:
            cache.setdefault(r["term"], []).append(r["alias"])
        self._alias_map = {k: tuple(v) for k, v in cache.items()}

    def set_alias_cache(self, alias_map: Optional[Dict[str, Any]]) -> None:
        """Install config-provided aliases and rewrite the cache table (P2).

        ``memory.aliases`` in config.yaml is the source of truth
        ({term: [aliases]}); this wholesale-replaces both the in-memory map
        and the ``memory_aliases`` cache. Unknown shapes are ignored, not
        raised — a malformed config must never break memory.
        """
        clean: Dict[str, Tuple[str, ...]] = {}
        if isinstance(alias_map, dict):
            for term, aliases in alias_map.items():
                if not isinstance(term, str) or not term.strip():
                    continue
                values = [
                    _fold_yo(str(a).strip().lower())
                    for a in (aliases if isinstance(aliases, (list, tuple)) else [aliases])
                    if isinstance(a, str) and a.strip()
                ]
                if values:
                    # Keys are folded too (P7): a ё-spelled config key must
                    # fire for an е-spelled query word and vice versa.
                    clean[_fold_yo(term.strip().lower())] = tuple(dict.fromkeys(values))
        self._alias_map = clean

        def _rewrite(conn: sqlite3.Connection) -> None:
            conn.execute("DELETE FROM memory_aliases")
            conn.executemany(
                "INSERT OR REPLACE INTO memory_aliases(term, alias) VALUES (?,?)",
                [(t, a) for t, aliases in clean.items() for a in aliases],
            )

        try:
            self._execute_write(_rewrite)
        except sqlite3.Error as exc:
            logger.debug("memory v2: alias cache rewrite failed: %s", exc)

    def _migrate_legacy_files(self) -> None:
        """One-shot import of MEMORY.md/USER.md entries into SQLite."""
        migrated = self._query(
            "SELECT value FROM meta WHERE key = 'legacy_migrated'"
        )
        if migrated:
            return

        imported = {"memory": 0, "user": 0}

        def _import(conn: sqlite3.Connection) -> None:
            for target in ("memory", "user"):
                path = self._path_for(target)
                if not path.exists():
                    continue
                entries = self._read_file(path)
                for content in entries:
                    if not content.strip():
                        continue
                    dup = conn.execute(
                        "SELECT 1 FROM memories WHERE target=? AND content=? LIMIT 1",
                        (target, content),
                    ).fetchone()
                    if dup:
                        continue
                    conn.execute(
                        "INSERT INTO memories(id, target, type, content, importance,"
                        " confidence, status, created_at, updated_at)"
                        " VALUES (?,?,?,?,?,?,?,?,?)",
                        (
                            str(uuid.uuid4()), target, "legacy", content, 0.5, 0.7,
                            "active", _now(), _now(),
                        ),
                    )
                    imported[target] += 1
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_migrated', ?)",
                (_now(),),
            )

        self._execute_write(_import)
        total = imported["memory"] + imported["user"]
        if total:
            logger.info("memory.db: migrated %d legacy entries from flat files", total)

    # ------------------------------------------------------------------
    # Live-state + snapshot
    # ------------------------------------------------------------------

    def _refresh_live_state(self) -> None:
        """Sync the in-memory entry lists (tool-response state) from SQLite.

        Live lists keep only visible entries, in snapshot order, as raw
        content strings — the shape tool responses always had.
        """
        self.memory_entries = [r["content"] for r in self._visible_rows("memory")]
        self.user_entries = [r["content"] for r in self._visible_rows("user")]

    def _visible_rows(self, target: str) -> List[sqlite3.Row]:
        """Visible rows for ``target`` in snapshot priority order."""
        rows = self._query(
            "SELECT * FROM memories WHERE target=? AND status IN ('active','pinned')"
            " ORDER BY (status='pinned') DESC, importance DESC,"
            " datetime(created_at) ASC",
            (target,),
        )
        return rows

    def _rebuild_snapshot(self) -> None:
        """Rebuild the frozen system-prompt snapshot from visible entries.

        Applies the char budget by dropping the least-important entries
        from the *prompt* only (they stay in the store). Threat-scans via
        the inherited sanitizer so a poisoned DB row cannot inject into the
        system prompt.
        """
        for target in ("memory", "user"):
            walk = self._budget_walk(target)
            self._snapshot_entry_contents[target] = walk.included_contents
            sanitized = self._sanitize_entries_for_snapshot(
                walk.texts, "MEMORY.md" if target == "memory" else "USER.md"
            )
            block = self._render_block(target, sanitized)
            # Standing-choices rule (tension-map driver): one line at the
            # end of the memory snapshot when decision/constraint entries
            # exist. A suffix of the rendered block, NOT an entry — it never
            # reaches recall/current_entries; and the snapshot is frozen at
            # load time, so the prompt-cache invariant holds.
            if target == "memory" and block and self._has_visible_standing_rows():
                block = f"{block}\n{_SNAPSHOT_STANDING_RULE}"
            self._system_prompt_snapshot[target] = block

    def _has_visible_standing_rows(self) -> bool:
        try:
            return bool(self._query(
                "SELECT 1 FROM memories WHERE target='memory'"
                " AND type IN ('decision','constraint')"
                " AND status IN ('active','pinned') LIMIT 1"
            ))
        except sqlite3.Error:
            return False

    class _ProjectionWalk(NamedTuple):
        """One budget pass over the visible rows (see :meth:`_budget_walk`)."""

        texts: List[str]                      # rendered entries included in the prompt
        included_contents: set                # their original content strings
        evicted_ids: List[str]                # visible rows dropped by the budget
        used: int                             # chars the projection costs
        visible: int                          # visible rows walked
        min_included_importance: Optional[float]  # lowest importance still in-prompt
        lane_overflow_ids: List[str] = field(default_factory=list)  # lane-1 rows that physically cannot fit

    def _budget_walk(self, target: str) -> "_ProjectionWalk":
        """Single source of the projection ordering and cost math.

        Shared by :meth:`_rebuild_snapshot` (freezes the prompt block), the
        v2 write telemetry (so the usage a memory write reports is by
        construction what the next session's snapshot will contain), and the
        lane-overflow report. Read-only: never mutates the frozen snapshot or
        the database, so calling it mid-session cannot break the
        prompt-cache invariant.
        """
        limit = self._char_limit(target)
        lanes = self._lane_rows(target)
        lane_overflow: List[str] = []

        def render_bounded(row: sqlite3.Row) -> str:
            text = self._render_entry_for_prompt(row)
            if len(text) > self._max_entry_chars:
                text = text[: self._max_entry_chars - 1].rstrip() + "…"
            return text

        def cost_of(text: str, first: bool) -> int:
            return len(text) + (0 if first else len(ENTRY_DELIMITER))

        texts: List[str] = []
        included_contents: set = set()
        included_ids: set = set()
        used = 0

        def admit(
            rows: List[sqlite3.Row], ceiling: Optional[int], *, stop_on_misfit: bool,
        ) -> int:
            """Admit rows in lane order under ``ceiling`` (full ``limit``
            when None). Returns the resume index for a later pass.

            First pass (capped, ``stop_on_misfit=True``) stops at the first
            row that does not fit the lane's starting ceiling — a smaller
            lower-priority row must never overtake a bigger higher-priority
            one by squeezing under the ceiling. The second pass
            (``stop_on_misfit=False``) skip-and-continues to the full limit,
            matching the long-standing single-walk utilization semantics
            (a huge mid-priority entry leaves room for smaller tail rows)."""
            nonlocal used
            for i, row in enumerate(rows):
                if row["id"] in included_ids:
                    continue
                text = render_bounded(row)
                cost = cost_of(text, not texts)
                cap = limit if ceiling is None else ceiling
                if used + cost > cap:
                    if stop_on_misfit:
                        return i
                    continue
                texts.append(text)
                included_contents.add(row["content"])
                included_ids.add(row["id"])
                used += cost
            return len(rows)

        # Lane 1 (pinned + constraints) has admission priority over the whole
        # budget. If it alone cannot fit, take pinned first, then constraints
        # in lane order, and record the ids that physically cannot make it —
        # "all standing rows are always in the prompt" is not promised.
        lane1 = lanes[1]
        lane1_used = sum(
            cost_of(render_bounded(r), i == 0) for i, r in enumerate(lane1)
        )
        if lane1_used > limit:
            lane1_sorted = sorted(
                lane1,
                key=lambda r: (r["status"] != "pinned",),
            )
            admit(lane1_sorted, None, stop_on_misfit=False)
            lane_overflow = [r["id"] for r in lane1 if r["id"] not in included_ids]
        else:
            admit(lane1, None, stop_on_misfit=False)

        # Lanes 2/3 split the remainder by the frozen standing share —
        # starting ceilings, not promised minimums: whatever one lane leaves
        # unused the other picks up, each lane resuming exactly where its
        # capped pass stopped (lane order is never reordered).
        remaining = limit - used
        lane2_cap = used + round(remaining * self._standing_share)
        lane3_cap = used + (remaining - (lane2_cap - used))
        stop2 = admit(lanes[2], lane2_cap, stop_on_misfit=True)
        stop3 = admit(lanes[3], lane3_cap, stop_on_misfit=True)
        admit(lanes[2][stop2:], None, stop_on_misfit=False)
        admit(lanes[3][stop3:], None, stop_on_misfit=False)

        excluded_telemetry = lanes.get(None, [])
        evicted_ids = [
            r["id"]
            for lane in (1, 2, 3)
            for r in lanes[lane]
            if r["id"] not in included_ids
        ]
        min_importance: Optional[float] = None
        included_rows = {
            r["id"]: r
            for lane in (1, 2, 3)
            for r in lanes[lane]
            if r["id"] in included_ids
        }
        for rid in included_ids:
            imp = included_rows[rid]["importance"]
            min_importance = imp if min_importance is None else min(min_importance, imp)
        self._snapshot_lane_overflow[target] = lane_overflow or None
        return self._ProjectionWalk(
            texts,
            included_contents,
            evicted_ids,
            used,
            len(lanes[1]) + len(lanes[2]) + len(lanes[3]) + len(excluded_telemetry),
            min_importance,
            lane_overflow,
        )

    # Snapshot admission policy (Gate 1 §4.3): one lane per row, by type and
    # status — never by the importance number, so standing decisions stay
    # visible even at historical 0.05 (their values are not backfilled).
    _LANE1_TYPES = ("constraint",)
    _LANE2_TYPES = ("decision", "preference")

    def _lane_rows(self, target: str) -> Dict[Optional[int], List[sqlite3.Row]]:
        """Visible rows grouped into snapshot lanes, each deterministically
        ordered (``pinned DESC, importance DESC, updated_at DESC, id ASC``).

        Lane ``None`` marks awareness telemetry (``written_by`` starting with
        ``awareness``): excluded from the static snapshot by policy — the
        per-turn orchestrator pack and tool recall still serve it.
        """
        rows = self._query(
            "SELECT * FROM memories WHERE target=? AND status IN ('active','pinned')"
            " ORDER BY (status='pinned') DESC, importance DESC,"
            " datetime(updated_at) DESC, id ASC",
            (target,),
        )
        lanes: Dict[Optional[int], List[sqlite3.Row]] = {1: [], 2: [], 3: [], None: []}
        for row in rows:
            written_by = str(row["written_by"] or "")
            if row["status"] == "pinned":
                lanes[1].append(row)  # explicit user pin outranks everything
            elif written_by.startswith("awareness"):
                lanes[None].append(row)  # raw telemetry never sits in the prompt
            elif row["type"] in self._LANE1_TYPES:
                lanes[1].append(row)
            elif row["type"] in self._LANE2_TYPES:
                lanes[2].append(row)
            else:
                lanes[3].append(row)
        return lanes

    @staticmethod
    def _render_entry_for_prompt(row: sqlite3.Row) -> str:
        """Render one row for the snapshot, adding [type] for binding types."""
        content = row["content"]
        if row["type"] in _PREFIXED_TYPES:
            return f"[{row['type']}] {content}"
        return content

    # ------------------------------------------------------------------
    # Projections
    # ------------------------------------------------------------------

    def _rewrite_projection(self, target: str) -> None:
        """Rewrite MEMORY.md/USER.md from the visible SQLite entries.

        The flat files are derived views: human-readable, git-trackable,
        rebuilt after every mutation. Direct external edits to them are
        intentionally overwritten (SQLite is canonical).
        """
        rows = self._visible_rows(target)
        contents = [r["content"] for r in rows]
        self._set_entries(target, contents)
        path = self._path_for(target)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._write_file(path, contents)

    # ------------------------------------------------------------------
    # Mutations (public tool surface — parent contract preserved)
    # ------------------------------------------------------------------

    def add(
        self,
        target: str,
        content: str,
        entry_type: Optional[str] = None,
        importance: Optional[float] = None,
        written_by: Optional[str] = None,
        project: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Insert a typed entry. Legacy two-arg calls keep working.

        ``written_by`` records the bus consumer that produced the entry
        (``"main:{session_id}"``, ``"cron:{job_id}"``, …) — the scoped-revert
        provenance; ``project`` binds the entry to a realm (Phase 3; scoped
        consumers see only their project's rows plus global ones).
        """
        if target not in ("memory", "user"):
            return {"success": False, "error": f"Unknown target '{target}'."}
        content = (content or "").strip()
        if not content:
            return {"success": False, "error": "Content cannot be empty."}

        scan_error = self._scan_for_add(content)
        if scan_error:
            return {"success": False, "error": scan_error}

        entry_type = self._normalize_type(entry_type, target)
        requested_importance = importance
        importance = self._normalize_importance(importance, entry_type)

        inserted_id: Optional[str] = None

        def _insert(conn: sqlite3.Connection) -> None:
            nonlocal inserted_id
            dup = conn.execute(
                "SELECT id FROM memories WHERE target=? AND content=? AND status!='deprecated' LIMIT 1",
                (target, content),
            ).fetchone()
            if dup:
                inserted_id = None
                return
            inserted_id = str(uuid.uuid4())
            conn.execute(
                "INSERT INTO memories(id, target, type, content, importance, confidence,"
                " status, project, written_by, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?, 'active', ?, ?, ?, ?)",
                (inserted_id, target, entry_type, content, importance, 0.7,
                 (project or None), (written_by or None), _now(), _now()),
            )

        self._execute_write(_insert)

        if inserted_id is None:
            resp = self._success_response(target, "Entry already exists (no duplicate added).")
            resp["id"] = None
            return resp

        self._rewrite_projection(target)
        resp = self._success_response(target, f"Entry added (type={entry_type}).")
        resp["id"] = inserted_id
        if requested_importance is None:
            # Transparency (Gate 1 §4.1): a type default was applied — say
            # so instead of silently storing a number the caller never sent.
            resp["importance_applied"] = {
                "requested": None,
                "stored": importance,
                "rule": f"type-default({entry_type})={importance}",
            }

        # Contradiction hint for standing decisions/rules: ranked candidates
        # WITH evidence (shared terms + score). Suggest-only by design — no
        # ready mutation payload (the 2026-08-30 graph TZ: the old
        # suggested_deprecate pushed the model to act on an arbitrary top
        # match from a noisy matcher). The model reviews the evidence and
        # either supersede (had it not added yet) or links by ids.
        if entry_type in _TENSION_TYPES:
            related = self._find_related_active(target, entry_type, content, exclude_id=inserted_id)
            if related:
                resp["related_active"] = related
                resp["hint"] = (
                    f"Similar active {entry_type} entries exist (ranked by shared terms). "
                    "This new entry was already added; if one of the candidates is genuinely "
                    "superseded by it, finish the change with memory(action=deprecate, "
                    f"old_id=<candidate id>, superseded_by_id={inserted_id}, reason=<why>). "
                    "Next time prefer the one-call memory(action=supersede, old_id=..., "
                    "content=..., reason=...) BEFORE adding. Ignore candidates that only "
                    "share generic words."
                )
        return resp

    def replace(
        self,
        target: str,
        old_text: str,
        new_content: str,
        entry_type: Optional[str] = None,
        importance: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Update the entry whose content contains ``old_text`` (parent contract)."""
        if target not in ("memory", "user"):
            return {"success": False, "error": f"Unknown target '{target}'."}
        old_text = (old_text or "").strip()
        new_content = (new_content or "").strip()
        if not old_text:
            return {"success": False, "error": "old_text cannot be empty."}
        if not new_content:
            return {"success": False, "error": "new_content cannot be empty. Use 'remove' to delete entries."}

        scan_error = self._scan_for_add(new_content)
        if scan_error:
            return {"success": False, "error": scan_error}

        new_type = self._normalize_type(entry_type, target) if entry_type else None
        new_importance = self._normalize_importance(importance) if importance is not None else None
        clamped = (
            importance is not None and new_importance is not None
            and abs(new_importance - float(importance)) > 1e-9
        )

        outcome: Dict[str, Any] = {}

        def _update(conn: sqlite3.Connection) -> None:
            rows = conn.execute(
                "SELECT id, content FROM memories WHERE target=? AND ulower(content) LIKE ?"
                " AND status!='deprecated'",
                (target, f"%{old_text.lower()}%"),
            ).fetchall()
            if not rows:
                outcome["no_match"] = True
                return
            unique = {r["content"] for r in rows}
            if len(unique) > 1:
                previews = [r["content"][:80] + ("..." if len(r["content"]) > 80 else "") for r in rows]
                outcome.update({
                    "success": False,
                    "error": f"Multiple entries matched '{old_text}'. Be more specific.",
                    "matches": previews,
                })
                return
            row_id = rows[0]["id"]
            sets = ["content=?", "updated_at=?"]
            params: List[Any] = [new_content, _now()]
            if new_type:
                sets.append("type=?")
                params.append(new_type)
            if new_importance is not None:
                sets.append("importance=?")
                params.append(new_importance)
            params.append(row_id)
            conn.execute(
                f"UPDATE memories SET {', '.join(sets)} WHERE id=?", params,
            )
            outcome.update({"success": True})

        self._execute_write(_update)
        if outcome.get("no_match"):
            return self._no_match_error("replace", target, old_text)
        if not outcome.get("success"):
            return outcome
        self._rewrite_projection(target)
        resp = self._success_response(target, "Entry replaced.")
        if clamped:
            resp["importance_applied"] = {
                "requested": importance,
                "stored": new_importance,
                "rule": "clamped to [0, 1]",
            }
        return resp

    def remove(self, target: str, old_text: str) -> Dict[str, Any]:
        """Hard-delete the entry containing ``old_text`` (parent contract).

        For standing decisions prefer ``deprecate`` — removal is for garbage.
        """
        if target not in ("memory", "user"):
            return {"success": False, "error": f"Unknown target '{target}'."}
        old_text = (old_text or "").strip()
        if not old_text:
            return {"success": False, "error": "old_text cannot be empty."}

        outcome: Dict[str, Any] = {}

        def _delete(conn: sqlite3.Connection) -> None:
            rows = conn.execute(
                "SELECT id, content FROM memories WHERE target=? AND ulower(content) LIKE ?"
                " AND status!='deprecated'",
                (target, f"%{old_text.lower()}%"),
            ).fetchall()
            if not rows:
                outcome["no_match"] = True
                return
            unique = {r["content"] for r in rows}
            if len(unique) > 1:
                previews = [r["content"][:80] + ("..." if len(r["content"]) > 80 else "") for r in rows]
                outcome.update({
                    "success": False,
                    "error": f"Multiple entries matched '{old_text}'. Be more specific.",
                    "matches": previews,
                })
                return
            row_id = rows[0]["id"]
            conn.execute("DELETE FROM memories WHERE id=?", (row_id,))
            conn.execute("DELETE FROM memory_links WHERE source_id=? OR target_id=?", (row_id, row_id))
            outcome.update({"success": True})

        self._execute_write(_delete)
        if outcome.get("no_match"):
            return self._no_match_error("remove", target, old_text)
        if not outcome.get("success"):
            return outcome
        self._rewrite_projection(target)
        return self._success_response(target, "Entry removed.")

    # ------------------------------------------------------------------
    # v2 write telemetry + error feedback
    # ------------------------------------------------------------------

    def _success_response(self, target: str, message: str = None) -> Dict[str, Any]:
        """Success telemetry over the PROMPT projection, not the whole store.

        The inherited v1 response measured every visible entry against the
        char limit, so a store that had outgrown its prompt read
        ``"100% — 3,092/2,200 chars"`` — a number the model dutifully
        "fixed" by deleting searchable entries (live incident 2026-08-19:
        ~40 memory calls squeezing 3,722 → 2,199 chars, five entries hard-
        deleted, details surviving only in an Obsidian archive). The v2
        budget already drops the excess from the prompt automatically, so
        the honest usage is the projection's size; entries beyond it are
        reported as cold storage with an explicit do-not-remove instruction.
        """
        self._consolidation_failures = 0  # progress resets the per-turn cap (#42405)
        walk = self._budget_walk(target)
        limit = self._char_limit(target)
        pct = min(100, int((walk.used / limit) * 100)) if limit > 0 else 0
        evicted = walk.visible - len(walk.texts)
        resp = {
            "success": True,
            "done": True,
            "target": target,
            "usage": f"{pct}% — {walk.used:,}/{limit:,} chars",
            "entry_count": walk.visible,
        }
        if message:
            resp["message"] = message
        if evicted > 0:
            resp["evicted_to_cold"] = evicted
            resp["note"] = (
                f"Write saved. Prompt budget is full: {evicted} of {walk.visible} entries "
                "live in cold storage — automatically excluded from the prompt, still "
                "fully searchable via recall. Eviction is automatic; do NOT remove, "
                "shorten or archive entries to free space. This update is complete — "
                "do not repeat it."
            )
        else:
            resp["note"] = "Write saved. This update is complete — do not repeat it."
        return resp

    def _no_match_error(self, action: str, target: str, old_text: str) -> Dict[str, Any]:
        """No-match error carrying the store's current entries (v1 contract).

        The v2 mutations originally returned a bare ``No entry matched``
        dict, dropping v1's ``current_entries`` feedback — the model had to
        re-guess ``old_text`` blind and thrashed on retries (live incident
        2026-08-20: two failed replaces quoting a document's wording instead
        of the stored entry text). Restore the entries list and route through
        the per-turn consolidation-failure cap like v1.

        2026-08-31: when the text matches nothing in the requested store but
        DOES exist in the other one, say so — the four-in-a-row failure loop
        happened exactly because the entry lived in 'user' while every call
        addressed 'memory' and each miss looked like a quoting problem.
        """
        entries = [r["content"] for r in self._visible_rows(target)]
        err = {
            "success": False,
            "error": (
                f"No entry matched '{old_text}' in target '{target}'. Check "
                "current_entries below and retry with a short unique substring "
                f"of the exact stored text (to {action}) — or address the entry "
                "by its exact old_id."
            ),
            "current_entries": entries,
        }
        other = "user" if target == "memory" else "memory"
        try:
            hit = self._query(
                "SELECT 1 FROM memories WHERE target=? AND ulower(content) LIKE ?"
                " AND status!='deprecated' LIMIT 1",
                (other, f"%{(old_text or '').lower()}%"),
            )
            if hit:
                err["note"] = (
                    f"An entry matching this text exists in target '{other}' — "
                    f"retry with target='{other}'."
                )
                err["current_entries"] = [r["content"] for r in self._visible_rows(other)]
        except sqlite3.Error:
            pass
        return self._consolidation_failure(err)

    # ------------------------------------------------------------------
    # New v2 operations
    # ------------------------------------------------------------------

    @staticmethod
    def _resolve_entry_id(
        conn: sqlite3.Connection, target: str, ident: str, *, role: str = "entry",
    ) -> Tuple[Optional[str], Optional[str]]:
        """Resolve an entry identifier to a FULL UUID — or explain why not.

        Accepts the full 36-char UUID or an unambiguous prefix of 8+ chars
        (the short form retrieval surfaces render — the pack bullets and the
        recall neighbors show 8-char prefixes; before this resolver the model
        had to reach for sqlite3 to turn them into full ids).

        CROSS-TARGET correction (live 2026-08-31 incident): an exact id may
        point at the OTHER store ('user' vs 'memory') — retrieval surfaces
        show both without always labeling the target, so the model addresses
        mutations to the wrong one and gets "not found". When the id resolves
        uniquely in the other target, the resolution SUCCEEDS against that
        target; callers read the entry's actual target from the row instead
        of the request parameter. Returns ``(full_id, None)`` or
        ``(None, error)``; never mutates.
        """
        ident = (ident or "").strip()
        other = "user" if target == "memory" else "memory"

        def _try(store: str) -> Tuple[Optional[str], Optional[str]]:
            if len(ident) == 36:
                row = conn.execute(
                    "SELECT id FROM memories WHERE id=? AND target=?", (ident, store)
                ).fetchone()
                if row:
                    return ident, None
                return None, f"{role} id '{ident}' not found in target '{store}'."
            if 8 <= len(ident) < 36:
                rows = conn.execute(
                    "SELECT id FROM memories WHERE target=? AND id LIKE ?",
                    (store, ident + "%"),
                ).fetchall()
                if len(rows) == 1:
                    return rows[0]["id"], None
                if not rows:
                    return None, f"{role} id prefix '{ident}' matches no entry in target '{store}'."
                return None, (
                    f"{role} id prefix '{ident}' is ambiguous ({len(rows)} matches) — "
                    "use the full id from memory(action=read)."
                )
            return None, (
                f"{role} id must be the full UUID or an unambiguous 8+ char prefix, got '{ident}'."
            )

        resolved, err = _try(target)
        if resolved is not None:
            return resolved, None
        # Not in the requested store — try the other one before failing.
        cross, _ = _try(other)
        if cross is not None:
            return cross, None
        return None, err

    def deprecate(
        self,
        target: str,
        old_text: str = "",
        reason: str = "",
        old_id: Optional[str] = None,
        superseded_by_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Mark an entry deprecated (hidden from retrieval/snapshot, kept for audit).

        Resolution of the OLD entry: exact ``old_id`` (preferred — no
        substring guessing) or the legacy ``old_text`` LIKE match. Successor
        linking, in priority order:

        1. ``superseded_by_id`` — exact id. Validated strictly (exists,
           same target, not the old entry itself, not deprecated); any
           violation is an ERROR and the old entry is NOT deprecated —
           an explicit id must never produce a half-completed operation.
        2. Legacy ``superseded by: <fragment>`` marker in ``reason`` —
           first-line fragment matched as a substring. A miss keeps the
           soft-degradation contract (deprecate succeeds) but is now
           OBSERVABLE: ``link_created: false`` + ``warning``.
        """
        if target not in ("memory", "user"):
            return {"success": False, "error": f"Unknown target '{target}'."}
        old_id = (old_id or "").strip()
        old_text = (old_text or "").strip()
        if not old_id and not old_text:
            return {"success": False, "error": "old_id or old_text is required."}

        outcome: Dict[str, Any] = {}

        def _dep(conn: sqlite3.Connection) -> None:
            if old_id:
                # Full UUID or an unambiguous 8+ char prefix (the short form
                # retrieval surfaces show) — resolved before any mutation.
                # Resolution crosses targets: an id that belongs to the other
                # store operates on its ACTUAL store (2026-08-31 incident:
                # the entry lived in 'user' while every call said 'memory').
                resolved, err = self._resolve_entry_id(
                    conn, target, old_id, role="old_id"
                )
                if resolved is None:
                    outcome.update({"success": False, "error": err})
                    return
                row = conn.execute(
                    "SELECT id, content, status, target FROM memories WHERE id=?",
                    (resolved,),
                ).fetchone()
                if row["target"] != target:
                    outcome["target_corrected"] = row["target"]
                if row["status"] not in ("active", "pinned", "dormant"):
                    outcome.update({
                        "success": False,
                        "error": f"old_id entry is already {row['status']}; nothing to deprecate.",
                    })
                    return
            else:
                rows = conn.execute(
                    "SELECT id, content, status FROM memories WHERE target=? AND ulower(content) LIKE ?"
                    " AND status IN ('active','pinned','dormant')",
                    (target, f"%{old_text.lower()}%"),
                ).fetchall()
                if not rows:
                    outcome["no_match"] = True
                    return
                unique = {r["content"] for r in rows}
                if len(unique) > 1:
                    previews = [r["content"][:80] + ("..." if len(r["content"]) > 80 else "") for r in rows]
                    outcome.update({
                        "success": False,
                        "error": f"Multiple entries matched '{old_text}'. Be more specific or pass old_id.",
                        "matches": previews,
                    })
                    return
                row = rows[0]

            # Resolve the successor BEFORE mutating — explicit ids must fail
            # closed, and marker misses must be visible in the response.
            successor: Optional[str] = None
            soft_miss = False
            if superseded_by_id:
                succ_id, succ_err = self._resolve_entry_id(
                    conn, target, superseded_by_id, role="superseded_by_id"
                )
                if succ_id is None:
                    outcome.update({
                        "success": False,
                        "error": f"{succ_err} Old entry left unchanged.",
                    })
                    return
                succ = conn.execute(
                    "SELECT id, status FROM memories WHERE id=?", (succ_id,)
                ).fetchone()
                if succ["id"] == row["id"]:
                    outcome.update({
                        "success": False,
                        "error": "superseded_by_id equals old_id (self-link). Old entry left unchanged.",
                    })
                    return
                if succ["status"] == "deprecated":
                    outcome.update({
                        "success": False,
                        "error": "superseded_by_id entry is deprecated. Old entry left unchanged.",
                    })
                    return
                successor = succ["id"]
            else:
                match = _SUPERSEDED_BY_RE.search(reason or "")
                if match:
                    frag = match.group(1).strip().strip('"').strip("'")
                    if frag:
                        hit = conn.execute(
                            "SELECT id FROM memories WHERE target=? AND ulower(content) LIKE ?"
                            " AND status!='deprecated' LIMIT 1",
                            (target, f"%{frag.lower()}%"),
                        ).fetchone()
                        if hit:
                            successor = hit["id"]
                        else:
                            soft_miss = True

            conn.execute(
                "UPDATE memories SET status='deprecated', deprecate_reason=?, updated_at=?"
                " WHERE id=?",
                ((reason or "").strip() or None, _now(), row["id"]),
            )
            if successor:
                conn.execute(
                    "INSERT OR REPLACE INTO memory_links(source_id, target_id, relation_type, created_at)"
                    " VALUES (?,?, 'supersedes', ?)",
                    (successor, row["id"], _now()),
                )
            outcome.update({
                "success": True,
                "deprecated_content": row["content"][:120],
                "old_id": row["id"],
                "link_created": successor is not None,
            })
            if successor:
                outcome["superseded_by"] = successor
            if soft_miss:
                outcome["warning"] = (
                    "Link not created: the 'superseded by:' fragment matched no active "
                    "entry. The deprecate itself succeeded. To link by id, use "
                    "deprecate(old_id=..., superseded_by_id=<new entry id>, reason=...)."
                )

        self._execute_write(_dep)
        if outcome.get("no_match"):
            return self._no_match_error("deprecate", target, old_text)
        if not outcome.get("success"):
            return outcome
        actual_target = outcome.get("target_corrected") or target
        self._rewrite_projection(actual_target)
        resp = self._success_response(actual_target, "Entry deprecated (kept in history, hidden from search).")
        resp.update({
            "old_id": outcome.get("old_id"),
            "link_created": outcome.get("link_created", False),
            "target": actual_target,
        })
        if outcome.get("target_corrected"):
            resp["note"] = (
                f"target corrected: the entry lives in '{actual_target}', not "
                f"'{target}' — the operation was applied to its actual store."
            )
        if outcome.get("superseded_by"):
            resp["superseded_by"] = outcome["superseded_by"]
        if outcome.get("warning"):
            resp["warning"] = outcome["warning"]
        return resp

    def supersede(
        self,
        target: str,
        old_id: str,
        content: str,
        entry_type: Optional[str] = None,
        importance: Optional[float] = None,
        reason: str = "",
        written_by: Optional[str] = None,
        project: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Atomic decision change: new entry + old deprecation + provenance
        link in ONE transaction (2026-08-30 graph TZ, approach B).

        Replaces the fragile two-step add→deprecate-marker protocol (the
        marker never fired organically: paraphrases don't match substrings,
        and deprecate-before-add can't find the successor). Any failure —
        unknown/deprecated/foreign old_id, duplicate content, scan rejection
        — leaves BOTH entries and the graph untouched.
        """
        if target not in ("memory", "user"):
            return {"success": False, "error": f"Unknown target '{target}'."}
        old_id = (old_id or "").strip()
        content = (content or "").strip()
        if not old_id:
            return {"success": False, "error": "old_id is required for supersede."}
        if not content:
            return {"success": False, "error": "content cannot be empty."}

        scan_error = self._scan_for_add(content)
        if scan_error:
            return {"success": False, "error": scan_error}

        entry_type = self._normalize_type(entry_type, target)
        importance = self._normalize_importance(importance)
        outcome: Dict[str, Any] = {}
        new_id_holder: List[str] = []

        def _sup(conn: sqlite3.Connection) -> None:
            resolved, err = self._resolve_entry_id(conn, target, old_id, role="old_id")
            if resolved is None:
                outcome.update({"success": False, "error": err})
                return
            old = conn.execute(
                "SELECT id, content, status, type, target FROM memories WHERE id=?",
                (resolved,),
            ).fetchone()
            if old["status"] not in ("active", "pinned", "dormant"):
                outcome.update({
                    "success": False,
                    "error": f"old_id entry is already {old['status']}; supersede needs an active entry.",
                })
                return
            # Cross-target correction: the supersede lands in the OLD entry's
            # actual store (2026-08-31: entries addressed to 'memory' that
            # live in 'user' failed as "not found" four times in a row).
            actual_target = old["target"]
            if actual_target != target:
                outcome["target_corrected"] = actual_target
                eff_type = self._normalize_type(entry_type, actual_target)
            else:
                eff_type = entry_type
            dup = conn.execute(
                "SELECT id FROM memories WHERE target=? AND content=? AND status!='deprecated' LIMIT 1",
                (actual_target, content),
            ).fetchone()
            if dup:
                outcome.update({
                    "success": False,
                    "error": (
                        "The new content already exists as an active entry "
                        f"(id={dup['id']}). To link the already-added entry, use "
                        "deprecate(old_id=..., superseded_by_id=..., reason=...) instead."
                    ),
                })
                return
            new_id = str(uuid.uuid4())
            conn.execute(
                "INSERT INTO memories(id, target, type, content, importance, confidence,"
                " status, project, written_by, created_at, updated_at)"
                " VALUES (?,?,?,?,?,?, 'active', ?, ?, ?, ?)",
                (new_id, actual_target, eff_type, content, importance, 0.7,
                 (project or None), (written_by or None), _now(), _now()),
            )
            conn.execute(
                "UPDATE memories SET status='deprecated', deprecate_reason=?, updated_at=?"
                " WHERE id=?",
                ((reason or "").strip() or None, _now(), old["id"]),
            )
            conn.execute(
                "INSERT INTO memory_links(source_id, target_id, relation_type, created_at)"
                " VALUES (?,?, 'supersedes', ?)",
                (new_id, old["id"], _now()),
            )
            new_id_holder.append(new_id)
            outcome.update({
                "success": True,
                "old_id": old["id"],
                "new_id": new_id,
                "deprecated_content": old["content"][:120],
                "link_created": True,
                "relation_type": "supersedes",
            })

        self._execute_write(_sup)
        if not outcome.get("success"):
            return outcome
        actual_target = outcome.get("target_corrected") or target
        self._rewrite_projection(actual_target)
        resp = self._success_response(
            actual_target,
            "Decision superseded: new entry active, old entry deprecated, "
            "provenance link written.",
        )
        resp.update({
            "target": actual_target,
            "old_id": outcome["old_id"],
            "new_id": outcome["new_id"],
            "link_created": True,
            "relation_type": "supersedes",
            "deprecated_content": outcome["deprecated_content"],
        })
        if outcome.get("target_corrected"):
            resp["note"] = (
                f"target corrected: the old entry lives in '{actual_target}', not "
                f"'{target}' — both sides of the supersede were applied to its "
                "actual store."
            )
        return resp

    def link(
        self,
        target: str,
        old_id: Optional[str] = None,
        old_text: Optional[str] = None,
        new_id: Optional[str] = None,
        relation_type: str = "derived_from",
        reason: str = "",
    ) -> Dict[str, Any]:
        """Create an explicit typed edge between two entries (v5).

        Semantics: ``old`` is the SOURCE (the rejected alternative / the
        origin), ``new`` is the TARGET (the winner / the descendant). This
        is the write path the causality assignment demanded — without it the
        typed-edge vocabulary is dead weight ("a feature needs its consumer
        outside its own package"). supersede/deprecate are untouched: they
        keep auto-writing ``supersedes``.

        Validation: both ids must exist (8+ char unambiguous prefixes are
        accepted, cross-target corrected like every other mutation), must
        differ, the type must be in LINK_RELATION_TYPES, and
        ``rejected_in_favor_of`` requires a non-empty reason. A duplicate
        (source, target, relation_type) PK updates reason/created_at in
        place — an idempotent re-statement, not an error.
        """
        if target not in ("memory", "user"):
            return {"success": False, "error": f"Unknown target '{target}'."}
        relation_type = (relation_type or "").strip()
        if relation_type not in LINK_RELATION_TYPES:
            return {
                "success": False,
                "error": (
                    f"Unknown relation_type '{relation_type}'. Use one of: "
                    + ", ".join(sorted(LINK_RELATION_TYPES)) + "."
                ),
            }
        reason = (reason or "").strip()
        if relation_type == "rejected_in_favor_of" and not reason:
            return {
                "success": False,
                "error": (
                    "rejected_in_favor_of requires a non-empty reason "
                    "(why the alternative was rejected)."
                ),
            }
        if not (old_id or old_text):
            return {"success": False, "error": "old_id or old_text is required."}
        if not new_id:
            return {"success": False, "error": "new_id is required."}

        outcome: Dict[str, Any] = {}

        def _lk(conn: sqlite3.Connection) -> None:
            if old_id:
                src_id, err = self._resolve_entry_id(conn, target, old_id, role="old_id")
                if src_id is None:
                    outcome.update({"success": False, "error": err, "no_match": True})
                    return
            else:
                needle = (old_text or "").strip().lower()
                hits = conn.execute(
                    "SELECT id FROM memories WHERE target=? AND ulower(content) LIKE ?"
                    " ORDER BY datetime(created_at) DESC LIMIT 2",
                    (target, f"%{needle}%"),
                ).fetchall()
                if not hits:
                    outcome.update({"success": False, "no_match": True})
                    return
                if len(hits) > 1:
                    outcome.update({
                        "success": False,
                        "error": f"Multiple entries matched '{old_text}'. Be more specific or pass old_id.",
                    })
                    return
                src_id = hits[0]["id"]
            new_res, new_err = self._resolve_entry_id(conn, target, new_id, role="new_id")
            if new_res is None:
                outcome.update({"success": False, "error": new_err, "no_match": True})
                return
            if src_id == new_res:
                outcome.update({
                    "success": False,
                    "error": "old and new resolve to the same entry (self-link).",
                })
                return
            src_status = conn.execute(
                "SELECT status FROM memories WHERE id=?", (src_id,)
            ).fetchone()
            new_row = conn.execute(
                "SELECT status FROM memories WHERE id=?", (new_res,)
            ).fetchone()
            if relation_type == "rejected_in_favor_of" and new_row and new_row["status"] == "deprecated":
                outcome.update({
                    "success": False,
                    "error": (
                        "new_id entry is deprecated — a rejected alternative "
                        "cannot lose to a dead decision. Old link unchanged."
                    ),
                })
                return
            existing = conn.execute(
                "SELECT reason FROM memory_links"
                " WHERE source_id=? AND target_id=? AND relation_type=?",
                (src_id, new_res, relation_type),
            ).fetchone()
            conn.execute(
                "INSERT OR REPLACE INTO memory_links"
                "(source_id, target_id, relation_type, created_at, reason)"
                " VALUES (?,?,?,?,?)",
                (src_id, new_res, relation_type, _now(), reason or None),
            )
            outcome.update({
                "success": True,
                "source_id": src_id,
                "target_id": new_res,
                "relation_type": relation_type,
                "reason": reason or None,
                "updated_existing": existing is not None,
                "source_status": src_status["status"] if src_status else None,
            })

        self._execute_write(_lk)
        if outcome.get("no_match"):
            return self._no_match_error("link", target, old_text or old_id)
        return outcome

    def recall(
        self,
        query: str,
        target: Optional[str] = None,
        types: Optional[List[str]] = None,
        status: str = "active",
        limit: int = 10,
    ) -> Dict[str, Any]:
        """Search memories (FTS5, LIKE fallback) and bump access stats.

        Returns matching entries with their type/status metadata — this is
        the Phase-2 scoring hook (``access_count`` / ``last_accessed_at``
        feed future relevance weighting).
        """
        query = (query or "").strip()
        if not query:
            return {"success": False, "error": "query cannot be empty."}

        rows = self._search_rows(query, target, types, status, limit)
        neighbors: Dict[str, List[Dict[str, Any]]] = {}
        links: Dict[str, List[Dict[str, Any]]] = {}
        if rows:
            self._bump_access([r["id"] for r in rows])
            neighbors = self.supersedes_neighbors([r["id"] for r in rows])
            links = self.link_neighbors([r["id"] for r in rows])
        self.log_recall(
            "memory-read", None,
            _query_stems(query) + _query_exact_terms(query),
            len(rows), len(rows), bool(rows),
        )

        results = []
        for r in rows:
            item = {
                "id": r["id"],
                "target": r["target"],
                "type": r["type"],
                "status": r["status"],
                "importance": r["importance"],
                "content": r["content"],
            }
            # Provenance rides along only when present, so link-free stores
            # produce byte-identical output to the pre-P1 surface.
            if neighbors.get(r["id"]):
                item["supersedes"] = neighbors[r["id"]]
            # v5 causality: non-supersedes 1-hop neighbors + the transitive
            # «what was tried before» thread. Attached only when present —
            # a link-free store renders exactly as before.
            if links.get(r["id"]):
                # supersedes уже показан однострочным полем выше — в links
                # оставляем только остальные типы (экономность retrieved-блока).
                item["links"] = [
                    l for l in links[r["id"]] if l.get("relation") != "supersedes"
                ]
                if not item["links"]:
                    del item["links"]
            if r["type"] in ("decision", "constraint"):
                thread = self.predecessor_thread(r["id"])
                if thread:
                    item["history"] = thread
            results.append(item)

        resp = {
            "success": True,
            "query": query,
            "results": results,
            "count": len(results),
        }
        # POSSIBLE tension map: when several ACTIVE decision/constraint
        # entries match the same query, surface them as an explicit pair
        # (both dates + shared terms as evidence) instead of loose hits.
        # Suggest-only — evidence lets the model reject glue-word pairs;
        # the per-turn orchestrator pack deliberately does NOT inject this.
        # Attached only when present, so tension-free recalls stay
        # byte-identical.
        possible = _tension_pairs([dict(r) for r in rows])
        if possible:
            resp["possible_tensions"] = possible[:3]
        return resp

    # ------------------------------------------------------------------
    # Phase-2 orchestrator API
    # ------------------------------------------------------------------

    def _alias_expand(
        self, query: str, stems: List[str], exact_terms: List[str],
    ) -> Tuple[List[str], List[str]]:
        """Expand search terms with configured aliases (P2 — search-only).

        Rules (§8.4): aliases apply ONLY to the stemming path — query tokens
        shorter than 4 chars keep the B′ exact-match path untouched, so a
        dictionary can never degrade short-term precision. Expansion only
        ADDS OR-terms (never removes/narrows); an alias of its own may be a
        short term and then joins the exact list. Capped so a fat dictionary
        cannot blow up the FTS query.
        """
        if not self._alias_map:
            return stems, exact_terms
        out_stems = list(stems)
        out_exact = list(exact_terms)
        for token in _TOKEN_SPLIT_RE.split(query or ""):
            token = _fold_yo(token.lower())
            if len(token) < _TOKEN_MIN_STEM:
                continue
            for alias in self._alias_map.get(token, ()):
                if len(alias) >= _TOKEN_MIN_STEM:
                    stem = alias[: max(_TOKEN_MIN_STEM, len(alias) - 3)]
                    if stem not in out_stems:
                        out_stems.append(stem)
                elif len(alias) == _TOKEN_EXACT_LEN and alias not in out_exact:
                    out_exact.append(alias)
        return (
            out_stems[: _TOKEN_SEARCH_MAX * 2],
            out_exact[:_TOKEN_SEARCH_MAX],
        )

    def normalized_query(self, query: str) -> "NormalizedQuery":
        """Build the one shared NormalizedQuery for a raw query string.

        Both the candidate generator (:meth:`recall_candidates`) and the
        orchestrator's relevance ranking consume THIS object — no second
        tokenization anywhere downstream (Gate 1 §4.2).
        """
        q = (query or "").strip()
        raw_stems = _query_stems(q)
        exact_terms = _query_exact_terms(q)
        extra_exact: List[str] = []
        expansions: Dict[str, Tuple[str, ...]] = {}
        if self._alias_map:
            for token in _TOKEN_SPLIT_RE.split(q):
                token = _fold_yo(token.lower())
                if len(token) < _TOKEN_MIN_STEM:
                    continue
                stem = token[: max(_TOKEN_MIN_STEM, len(token) - 3)]
                for alias in self._alias_map.get(token, ()):
                    if len(alias) >= _TOKEN_MIN_STEM:
                        alias_stem = alias[: max(_TOKEN_MIN_STEM, len(alias) - 3)]
                        if alias_stem != stem:
                            expansions.setdefault(stem, tuple())
                            if alias_stem not in expansions[stem]:
                                expansions[stem] = expansions[stem] + (alias_stem,)
                    elif (
                        len(alias) == _TOKEN_EXACT_LEN
                        and _fold_yo(alias) not in exact_terms
                        and _fold_yo(alias) not in extra_exact
                    ):
                        # Short domain aliases (vpn/dns) ride the exact-term
                        # path — the same contract the legacy _alias_expand
                        # applied (P2 §8.4: exactness for short terms).
                        extra_exact.append(_fold_yo(alias))
        exact_terms = [_fold_yo(t) for t in exact_terms] + extra_exact
        concepts = tuple(s for s in map(_fold_yo, raw_stems) if s not in _CONCEPT_STOP_STEMS)
        # Short domain terms (and short aliases) are first-class concepts
        # with exact-token semantics.
        for term in exact_terms:
            if term not in concepts and term not in _CONCEPT_STOP_STEMS:
                concepts = concepts + (term,)
        folded_expansions = tuple(
            (_fold_yo(stem), exps) for stem, exps in expansions.items()
        )
        return NormalizedQuery(
            raw=q,
            concepts=concepts,
            exact_terms=tuple(dict.fromkeys(exact_terms)),
            phrases=tuple(_query_phrases(q)),
            expansions=folded_expansions,
            alias_version=str(len(self._alias_map)),
        )

    def _fts_bm25(
        self, stems: Sequence[str], exact_terms: Sequence[str],
    ) -> Optional[Dict[int, float]]:
        """bm25(rank) per rowid for the same OR-match the candidate search
        uses; ``None`` when FTS5 is unavailable (LIKE path has no bm25 —
        the ranker treats missing bm25 as a neutral 0.0)."""
        terms = [f"{s}*" for s in stems] + [_fts_quote(t) for t in exact_terms]
        if not terms:
            return None
        conn = self._connect()
        try:
            with self._db_lock:
                rows = conn.execute(
                    "SELECT rowid, bm25(memories_fts) AS rank"
                    " FROM memories_fts WHERE memories_fts MATCH ? LIMIT 400",
                    (" OR ".join(terms),),
                ).fetchall()
            return {r["rowid"]: float(r["rank"]) for r in rows}
        except sqlite3.Error:
            return None

    def recall_candidates(
        self,
        query: str,
        limit: int = 30,
        project: Optional[str] = None,
        nq: Optional["NormalizedQuery"] = None,
    ) -> List[Dict[str, Any]]:
        """Full-metadata search candidates for the memory orchestrator.

        Unlike :meth:`recall` (exact-phrase FTS with whole-substring LIKE
        fallback — precision-oriented, for the tool surface), this is
        recall-oriented: the query is term-tokenized (see :func:`_query_stems`
        and :func:`_query_exact_terms`) and terms are OR-matched — long words
        as prefix stems (so a full inflected user message still hits entries),
        short domain terms (vpn, vps, dns) as exact tokens. Ranking is
        delegated to the orchestrator's scorer; no access bumping here — the
        orchestrator bumps only entries that actually enter the context pack.

        ``project`` applies the realm filter for scoped consumers (Phase 3,
        invariant Codex §8.4: no foreign-project memory by lexical accident):
        when set, only rows bound to that project **or unbound** (global)
        pass. ``None`` sees everything.
        """
        if nq is not None:
            stems = nq.search_stems
            exact_terms = list(nq.exact_terms)
        else:
            stems = _query_stems(query)
            exact_terms = _query_exact_terms(query)
        if not stems and not exact_terms:
            return []
        if nq is None:
            stems, exact_terms = self._alias_expand(query, stems, exact_terms)
            stems = list(dict.fromkeys(_fold_yo(s) for s in stems))
            exact_terms = list(dict.fromkeys(_fold_yo(t) for t in exact_terms))
        rows: Optional[List[sqlite3.Row]] = self._fts_search_any(stems, exact_terms)
        bm25_by_id: Optional[Dict[str, float]] = None
        if rows is not None:
            bm25_map = self._fts_bm25(stems, exact_terms)
            if bm25_map is not None:
                conn = self._connect()
                with self._db_lock:
                    id_rows = conn.execute(
                        "SELECT id, rowid FROM memories"
                    ).fetchall()
                bm25_by_id = {
                    r["id"]: bm25_map.get(r["rowid"], 0.0) for r in id_rows
                    if r["rowid"] in bm25_map
                }
        if rows is None:
            rows = self._like_search_any(stems, exact_terms)
        elif not rows and stems:
            # Empty FTS + stem terms: degrade to the folded LIKE search —
            # the safety net for an index drifted out of sync with the
            # folding contract (2026-08-24 defect class: raw index, folded
            # column). STEMS ONLY though: exact short terms must stay
            # exact-token (vpn ≠ vpnhub) — their substring would smear the
            # B′ precision contract, so an FTS miss on an exact term is a
            # real miss, not a fallback case.
            rows = self._like_search_any(stems, [])
        seen: set = set()
        out: List[Dict[str, Any]] = []
        for r in rows:
            rid = r["id"]
            if rid in seen:
                continue
            seen.add(rid)
            if r["status"] not in ("active", "pinned"):
                continue  # deprecated/archived never reach the prompt
            if project is not None and r["project"] not in (None, project):
                continue  # realm: foreign-project rows stay invisible
            cand = dict(r)
            if bm25_by_id is not None:
                # Missing id = the row reached us via the LIKE fallback —
                # no bm25 exists for it, the ranker treats that as neutral 0.
                cand["_bm25"] = bm25_by_id.get(rid, 0.0)
            out.append(cand)
            if len(out) >= max(1, int(limit)):
                break
        # 1-hop supersedes provenance (P1): the recalled trajectory, not just
        # the final state — what each entry replaced, and when it was decided.
        neighbors = self.supersedes_neighbors([c["id"] for c in out])
        links = self.link_neighbors([c["id"] for c in out])
        for cand in out:
            if neighbors.get(cand["id"]):
                cand["supersedes"] = neighbors[cand["id"]]
            if links.get(cand["id"]):
                cand["links"] = [
                    l for l in links[cand["id"]] if l.get("relation") != "supersedes"
                ]
                if not cand["links"]:
                    del cand["links"]
            if cand.get("type") in ("decision", "constraint"):
                thread = self.predecessor_thread(cand["id"])
                if thread:
                    cand["history"] = thread
        return out

    def supersedes_neighbors(
        self, row_ids: Sequence[str],
    ) -> Dict[str, List[Dict[str, Any]]]:
        """1-hop ``supersedes`` predecessors for the given rows (P1).

        One JOIN of ``memory_links`` restricted to the given ids — a
        neighbor's own neighbors are deliberately NOT followed (graph
        traversal is a roadmap non-goal; for <10K rows the written links are
        all a reader needs). Returns ``{row_id: [neighbor, ...]}`` with only
        the rows that actually supersede something; capped at 3 predecessors
        per row. Empty dict when the link table is empty — callers attach the
        data only when present so link-free stores render identically.
        """
        ids = [rid for rid in (row_ids or []) if rid]
        if not ids:
            return {}
        placeholders = ",".join("?" * len(ids))
        rows = self._query(
            "SELECT l.source_id AS sid, m.id AS nid, m.content AS ncontent,"
            " m.status AS nstatus, m.created_at AS ncreated, l.created_at AS linked"
            f" FROM memory_links l JOIN memories m ON m.id = l.target_id"
            f" WHERE l.relation_type='supersedes' AND l.source_id IN ({placeholders})"
            " ORDER BY datetime(l.created_at) DESC",
            tuple(ids),
        )
        out: Dict[str, List[Dict[str, Any]]] = {}
        for r in rows:
            entry = {
                "id": r["nid"],
                "short_id": r["nid"][:8],
                "content": r["ncontent"][:160],
                "status": r["nstatus"],
                "created_at": r["ncreated"],
                "linked_at": r["linked"],
            }
            bucket = out.setdefault(r["sid"], [])
            if len(bucket) < 3:
                bucket.append(entry)
        return out

    def link_neighbors(self, row_ids: Sequence[str]) -> Dict[str, List[Dict[str, Any]]]:
        """1-hop neighbors over EVERY relation type (v5), both directions.

        supersedes_neighbors() stays as the supersedes-only back-compat view;
        this is its generalization: an edge counts when the row is either
        endpoint — supersedes edges point winner→loser while
        rejected_in_favor_of edges point rejected→winner, so a one-sided
        query would miss half the vocabulary. Capped at 3 neighbors per
        (row, relation_type); reason rides along when present. Returns
        ``{row_id: [neighbor, ...]}``; rows without neighbors are omitted.
        """
        ids = [rid for rid in (row_ids or []) if rid]
        if not ids:
            return {}
        placeholders = ",".join("?" * len(ids))
        # JOIN both endpoints of every edge that touches the queried rows:
        # an edge between two queried rows must surface as a neighbor of
        # each of them, and the neighbor's metadata (content/type/status)
        # belongs to the OTHER side.
        rows = self._query(
            "SELECT l.source_id AS sid, l.target_id AS tid, l.relation_type AS rel,"
            " l.reason AS reason,"
            " sm.content AS scontent, sm.type AS stype, sm.status AS sstatus,"
            " sm.created_at AS screated,"
            " tm.content AS tcontent, tm.type AS ttype, tm.status AS tstatus,"
            " tm.created_at AS tcreated"
            " FROM memory_links l"
            " JOIN memories sm ON sm.id = l.source_id"
            " JOIN memories tm ON tm.id = l.target_id"
            f" WHERE l.source_id IN ({placeholders}) OR l.target_id IN ({placeholders})",
            tuple(ids) + tuple(ids),
        )
        out: Dict[str, List[Dict[str, Any]]] = {}
        per_type: Dict[Tuple[str, str], int] = {}
        ids_set = set(ids)
        # Direction names per edge type, from the queried row's viewpoint:
        # the neighbor either lost to / was replaced by this row, or the
        # reverse. An edge between TWO queried rows attaches to both.
        _DIRECTION = {
            ("supersedes", "source"): "replaced",
            ("supersedes", "target"): "superseded_by",
            ("rejected_in_favor_of", "source"): "lost_to",
            ("rejected_in_favor_of", "target"): "alternative",
            ("derived_from", "source"): "origin",
            ("derived_from", "target"): "derived",
        }
        for r in rows:
            for mine, other, side in (
                (r["sid"], r["tid"], "source"),
                (r["tid"], r["sid"], "target"),
            ):
                if mine not in ids_set or other == mine:
                    continue
                key = (mine, r["rel"])
                if per_type.get(key, 0) >= 3:
                    continue
                per_type[key] = per_type.get(key, 0) + 1
                if side == "source":
                    content, etype, status, created = (
                        r["tcontent"], r["ttype"], r["tstatus"], r["tcreated"],
                    )
                else:
                    content, etype, status, created = (
                        r["scontent"], r["stype"], r["sstatus"], r["screated"],
                    )
                out.setdefault(mine, []).append({
                    "id": other,
                    "short_id": other[:8] if other else None,
                    "relation": r["rel"],
                    "direction": _DIRECTION.get((r["rel"], side), "related"),
                    "content": (content or "")[:160],
                    "type": etype,
                    "status": status,
                    "reason": r["reason"],
                    "created_at": created,
                })
        return out

    _THREAD_MAX_DEPTH = 10

    def predecessor_thread(self, row_id: str) -> List[Dict[str, Any]]:
        """Transitive «what was tried before this» thread for one entry (v5).

        BFS over the losing/origin side of the graph, ≤``_THREAD_MAX_DEPTH``
        hops: outgoing ``supersedes`` (what this entry replaced), incoming
        ``rejected_in_favor_of`` (what lost to it), outgoing ``derived_from``
        (what it grew out of). A pure chain A→X→Y→D read from D returns
        [Y, X, A] — the guarantee the causality assignment asked for:
        lifting the winner shows every rejected alternative with its
        reason, so a dead branch cannot be re-proposed unnoticed. The
        visited-set drops cycles; the depth cap bounds the walk.

        Iterative BFS rather than one recursive CTE: the closure mixes two
        edge directions (see link_neighbors) and the edge set is tiny —
        a reversed-UNION CTE would buy nothing but complexity here.
        """
        row_id = (row_id or "").strip()
        if not row_id:
            return []
        thread: List[Dict[str, Any]] = []
        visited = {row_id}
        frontier = [row_id]
        for _depth in range(self._THREAD_MAX_DEPTH):
            if not frontier:
                break
            placeholders = ",".join("?" * len(frontier))
            rows = self._query(
                "SELECT l.relation_type AS rel,"
                " COALESCE(l.reason, m.deprecate_reason) AS reason,"
                " m.id AS nid, m.content AS ncontent, m.status AS nstatus,"
                " m.created_at AS ncreated"
                " FROM memory_links l"
                " JOIN memories m ON m.id = CASE"
                "   WHEN l.relation_type IN ('supersedes','derived_from')"
                "     THEN l.target_id ELSE l.source_id END"
                f" WHERE (l.relation_type IN ('supersedes','derived_from')"
                f"        AND l.source_id IN ({placeholders}))"
                f"    OR (l.relation_type='rejected_in_favor_of'"
                f"        AND l.target_id IN ({placeholders}))"
                " ORDER BY datetime(m.created_at)",
                tuple(frontier) * 2,
            )
            next_frontier: List[str] = []
            for r in rows:
                loser = r["nid"]
                if loser in visited:
                    continue
                visited.add(loser)
                next_frontier.append(loser)
                thread.append({
                    "id": loser,
                    "short_id": loser[:8],
                    "relation": r["rel"],
                    "content": (r["ncontent"] or "")[:160],
                    "status": r["nstatus"],
                    "reason": r["reason"],
                    "created_at": r["ncreated"],
                })
            frontier = next_frontier
        return thread

    def choice_report(self, days: int = 7) -> Dict[str, Any]:
        """Choice-memory digest: recent decision changes + active tensions.

        Powers the `hermes memory report` "Choice memory" section — the
        weekly "which decisions changed and why" view (Task 2c). Both parts
        are deterministic SQL/pairing, no LLM.
        """
        days = max(1, int(days))
        changes = [
            dict(r) for r in self._query(
                "SELECT l.created_at AS linked_at, a.content AS new_content,"
                " a.created_at AS new_created, b.content AS old_content,"
                " b.created_at AS old_created, b.deprecate_reason AS reason"
                " FROM memory_links l"
                " JOIN memories a ON a.id = l.source_id"
                " JOIN memories b ON b.id = l.target_id"
                " WHERE l.relation_type='supersedes'"
                " AND datetime(l.created_at) >= datetime('now', ?)"
                " ORDER BY datetime(l.created_at) DESC LIMIT 50",
                (f"-{days} days",),
            )
        ]
        standing = [
            dict(r) for r in self._query(
                "SELECT id, type, status, created_at, content FROM memories"
                " WHERE target='memory' AND type IN ('decision','constraint')"
                " AND status IN ('active','pinned')"
                " ORDER BY datetime(created_at) ASC"
            )
        ]
        pairs = _tension_pairs(standing)
        # Pairs involving decisions CREATED inside the window: a fresh
        # decision legitimately overlaps standing ones until they are
        # superseded or differentiated, so the pair count can GROW right
        # after a supersede (live 2026-08-30: 47→48 — the new "architecture
        # work" decision overlapped three old ones). Flagging those pairs
        # makes the delta readable instead of counterintuitive.
        window_ids = {
            r["id"] for r in self._query(
                "SELECT id FROM memories WHERE target='memory'"
                " AND datetime(created_at) >= datetime('now', ?)",
                (f"-{days} days",),
            )
        }
        window_pairs = 0
        for p in pairs:
            if any(e.get("id") in window_ids for e in p["entries"]):
                p["in_window"] = True
                window_pairs += 1
        return {
            "days": days,
            "changes": changes,
            # POSSIBLE tensions: full candidate count is reported separately
            # from the top-N display list — a display cap must never
            # masquerade as the total (the old report showed "10" only
            # because of cap=10 over ~50 mostly-false pairs).
            "possible_tensions": pairs[:10],
            "possible_tensions_total": len(pairs),
            "window_pairs": window_pairs,
        }

    def graph_integrity_summary(self) -> Dict[str, Any]:
        """Graph health for `hermes memory report` and tests (schema v4).

        total/valid/orphan over ``memory_links`` (v4 FKs make orphans
        unrepresentable post-migration, but the summary still computes them
        so a tampered database is visible), supersedes vs structural split,
        ``PRAGMA foreign_key_check`` violations, and any migration issues
        recorded in ``meta``.
        """
        total = self._query("SELECT COUNT(*) AS c FROM memory_links")[0]["c"]
        orphan = self._query(
            "SELECT COUNT(*) AS c FROM memory_links l"
            " LEFT JOIN memories a ON a.id = l.source_id"
            " LEFT JOIN memories b ON b.id = l.target_id"
            " WHERE a.id IS NULL OR b.id IS NULL"
        )[0]["c"]
        supersedes = self._query(
            "SELECT COUNT(*) AS c FROM memory_links WHERE relation_type='supersedes'"
        )[0]["c"]
        by_type = {
            r["relation_type"]: r["c"]
            for r in self._query(
                "SELECT relation_type, COUNT(*) AS c FROM memory_links"
                " GROUP BY relation_type ORDER BY c DESC"
            )
        }
        try:
            fk_violations = len(
                self._connect().execute("PRAGMA foreign_key_check").fetchall()
            )
        except sqlite3.Error:
            fk_violations = -1
        issues_rows = self._query(
            "SELECT value FROM meta WHERE key='memory_links_v4_migration_issues'"
        )
        migration_issues = []
        if issues_rows:
            try:
                import json as _json
                migration_issues = _json.loads(issues_rows[0]["value"])
            except (ValueError, TypeError):
                migration_issues = [{"reason": "unparseable issues report"}]
        return {
            "total": total,
            "valid": total - orphan,
            "orphan": orphan,
            "supersedes": supersedes,
            "structural": total - supersedes,
            "by_type": by_type,
            "foreign_key_violations": fk_violations,
            "migration_issues": migration_issues,
        }

    def rollback_consumer(self, written_by: str, reason: str = "") -> Dict[str, Any]:
        """Scoped revert (Phase 3): deprecate every active row from one consumer.

        The inverse in our semantics is a revision, never a deletion (roadmap
        §1.7-1.8): rows flip to ``deprecated`` with the reason recorded, stay
        auditable, and drop out of retrieval + snapshots on the next session.
        """
        written_by = (written_by or "").strip()
        if not written_by:
            return {"success": False, "error": "written_by cannot be empty."}
        affected: Dict[str, Any] = {}

        def _dep(conn: sqlite3.Connection) -> None:
            cur = conn.execute(
                "UPDATE memories SET status='deprecated', deprecate_reason=?, updated_at=?"
                " WHERE written_by=? AND status IN ('active','pinned')",
                ((reason or f"scoped revert for consumer {written_by}"), _now(), written_by),
            )
            affected["count"] = cur.rowcount

        self._execute_write(_dep)
        count = int(affected.get("count") or 0)
        if count:
            self._rewrite_projection("memory")
            self._rewrite_projection("user")
        return {"success": True, "deprecated": count, "written_by": written_by}

    def recent_entries(
        self,
        types: Optional[List[str]] = None,
        limit: int = 8,
    ) -> List[Dict[str, Any]]:
        """Most recently updated visible entries, optionally type-filtered."""
        wanted = tuple(t for t in (types or []) if t in ENTRY_TYPES)
        sql = (
            "SELECT * FROM memories WHERE status IN ('active','pinned')"
            " AND target IN ('memory','user')"
        )
        params: List[Any] = []
        if wanted:
            sql += f" AND type IN ({','.join('?' * len(wanted))})"
            params.extend(wanted)
        sql += " ORDER BY datetime(updated_at) DESC LIMIT ?"
        params.append(max(1, int(limit)))
        return [dict(r) for r in self._query(sql, tuple(params))]

    def snapshot_contents(self) -> set:
        """Original content strings currently present in the frozen prompt snapshot.

        Union across targets — the orchestrator uses it to keep its per-turn
        pack a *supplement* to the snapshot, never a duplication.
        """
        union: set = set()
        for contents in self._snapshot_entry_contents.values():
            union.update(contents)
        return union

    def bump_access(self, row_ids: List[str]) -> None:
        """Record retrieval usage (public wrapper for the orchestrator)."""
        self._bump_access(row_ids)

    # ------------------------------------------------------------------
    # Recall-audit log (Phase-4 P3 — observability)
    # ------------------------------------------------------------------

    def log_recall(
        self,
        channel: str,
        intent: Optional[str],
        terms: Sequence[str],
        candidates_before_score: int,
        candidates_after_score: int,
        outcome_nonempty: bool,
    ) -> None:
        """Append one recall-audit row. Best-effort, never raises (P3).

        Called by the orchestrator (``auto-pack``) and :meth:`recall`
        (``memory-read``). No-ops when ``memory.recall_log.enabled`` is false.
        """
        if not self._recall_log_enabled:
            return

        def _append(conn: sqlite3.Connection) -> None:
            conn.execute(
                "INSERT INTO memory_recall_log(ts, channel, intent, query_stems,"
                " candidates_before_score, candidates_after_score, outcome_nonempty)"
                " VALUES (?,?,?,?,?,?,?)",
                (
                    _now(), str(channel or "?"), intent or None,
                    " ".join(str(t) for t in (terms or []))[:200] or None,
                    int(candidates_before_score or 0),
                    int(candidates_after_score or 0),
                    1 if outcome_nonempty else 0,
                ),
            )

        try:
            self._execute_write(_append)
        except sqlite3.Error as exc:  # never fail a recall on its audit trail
            logger.debug("memory v2: recall log append failed: %s", exc)

    def recall_log_summary(self, days: int = 7, stale_days: int = 30) -> Dict[str, Any]:
        """Aggregate the recall log into a health digest (P3).

        The key metric is "knew but stayed silent": an empty outcome whose
        query terms recur. After the B′ fix an empty recall for a term that
        IS stored is an event worth investigating, not the norm.
        """
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max(1, int(days)))).isoformat(timespec="seconds")
        rows = self._query(
            "SELECT channel, intent, query_stems, candidates_before_score,"
            " candidates_after_score, outcome_nonempty FROM memory_recall_log"
            " WHERE ts >= ? ORDER BY ts",
            (cutoff,),
        )
        by_channel: Dict[str, Dict[str, int]] = {}
        empty_queries: Dict[str, int] = {}
        had_candidates_but_empty = 0
        for r in rows:
            bucket = by_channel.setdefault(r["channel"], {"total": 0, "nonempty": 0})
            bucket["total"] += 1
            bucket["nonempty"] += r["outcome_nonempty"]
            if not r["outcome_nonempty"]:
                if r["candidates_before_score"]:
                    had_candidates_but_empty += 1
                if r["query_stems"]:
                    key = r["query_stems"]
                    empty_queries[key] = empty_queries.get(key, 0) + 1
        total = len(rows)
        nonempty = sum(b["nonempty"] for b in by_channel.values())
        stale_cutoff = f"-{max(1, int(stale_days))} days"
        dead_weight = self._query(
            "SELECT COUNT(*) AS c FROM memories WHERE status='active'"
            " AND access_count=0 AND datetime(created_at) < datetime('now', ?)",
            (stale_cutoff,),
        )[0]["c"]
        top_accessed = [
            {"content": r["content"][:80], "access_count": r["access_count"]}
            for r in self._query(
                "SELECT content, access_count FROM memories"
                " ORDER BY access_count DESC, datetime(updated_at) DESC LIMIT 5"
            )
        ]
        return {
            "days": max(1, int(days)),
            "total_recalls": total,
            "nonempty_recalls": nonempty,
            "by_channel": by_channel,
            "empty_with_candidates": had_candidates_but_empty,
            "top_empty_queries": sorted(empty_queries.items(), key=lambda kv: -kv[1])[:5],
            "dead_weight_older_than_stale_days": dead_weight,
            "top_accessed": top_accessed,
        }

    def prune_recall_log(self, keep_days: int = 90) -> int:
        """Drop recall-audit rows older than ``keep_days``. Returns rows removed."""
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max(1, int(keep_days)))).isoformat(timespec="seconds")
        removed = {"n": 0}

        def _prune(conn: sqlite3.Connection) -> None:
            cur = conn.execute("DELETE FROM memory_recall_log WHERE ts < ?", (cutoff,))
            removed["n"] = cur.rowcount

        try:
            self._execute_write(_prune)
        except sqlite3.Error as exc:
            logger.debug("memory v2: recall log prune failed: %s", exc)
            return 0
        return int(removed["n"])

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    def _scan_for_add(self, content: str) -> Optional[str]:
        """Threat-scan content before it enters the store (strict scope)."""
        from tools.memory_tool import _scan_memory_content
        return _scan_memory_content(content)

    def _normalize_type(self, entry_type: Optional[str], target: str) -> str:
        if not entry_type:
            # Sensible defaults: user store entries describe the person.
            return "preference" if target == "user" else "fact"
        entry_type = entry_type.strip().lower()
        if entry_type not in ENTRY_TYPES:
            logger.debug("memory v2: unknown type '%s' — storing as fact", entry_type)
            return "fact"
        return entry_type

    # Intrinsic-importance defaults (Gate 1 §4.1): applied ONLY when the
    # caller did not pass a value — an explicit number is never rewritten.
    # Standing records (decisions/constraints) default high because they are
    # exactly the rows the snapshot lanes exist to keep visible.
    _DEFAULT_IMPORTANCE_BY_TYPE: Dict[str, float] = {
        "constraint": 0.9,
        "decision": 0.85,
        "preference": 0.6,
        "pattern": 0.5,
        "fact": 0.5,
        "legacy": 0.3,
    }

    def _normalize_importance(
        self, importance: Optional[float], entry_type: Optional[str] = None,
    ) -> float:
        if importance is None:
            return self._DEFAULT_IMPORTANCE_BY_TYPE.get(entry_type or "", 0.5)
        try:
            value = float(importance)
        except (TypeError, ValueError):
            return 0.5
        return max(0.0, min(1.0, value))

    def _search_rows(
        self,
        query: str,
        target: Optional[str],
        types: Optional[List[str]],
        status: str,
        limit: int,
    ) -> List[sqlite3.Row]:
        """FTS5-first search with LIKE fallback, post-filtered by metadata."""
        target = target if target in ("memory", "user") else None
        wanted_types = tuple(t for t in (types or []) if t in ENTRY_TYPES)
        statuses = ("pinned", "active") if status == "active" else (status,)

        rows = self._fts_search(query)
        if not rows:
            # FTS matches whole tokens only ("персонаж" ≠ "персонажа"), so a
            # zero-hit phrase query falls through to substring search.
            rows = self._like_search(query)
        if not rows:
            # Natural-language queries ("репутация сервер для блокировок")
            # rarely share one contiguous phrase with a stored entry — both
            # the phrase match and the whole-query substring miss while the
            # entries exist. Retry recall-oriented (stem/exact OR-search,
            # alias-expanded, the orchestrator's mechanics) before reporting
            # an empty recall.
            stems = _query_stems(query)
            exact_terms = _query_exact_terms(query)
            if stems or exact_terms:
                stems, exact_terms = self._alias_expand(query, stems, exact_terms)
                stems = list(dict.fromkeys(_fold_yo(s) for s in stems))
                exact_terms = list(dict.fromkeys(_fold_yo(t) for t in exact_terms))
                rows = self._fts_search_any(stems, exact_terms)
                if rows is None:
                    rows = self._like_search_any(stems, exact_terms)

        out = []
        for r in rows:
            if target and r["target"] != target:
                continue
            if wanted_types and r["type"] not in wanted_types:
                continue
            if r["status"] not in statuses:
                continue
            out.append(r)
            if len(out) >= limit:
                break
        return out

    def _fts_search(self, query: str) -> Optional[List[sqlite3.Row]]:
        """FTS5 MATCH search; ``None`` means FTS unavailable (fall back).

        The phrase is е-folded (P7) to match the folded index — both
        spellings of ё-words resolve on the phrase path, same as on the
        stem-OR fallback paths.
        """
        conn = self._connect()
        try:
            with self._db_lock:
                rows = conn.execute(
                    "SELECT m.* FROM memories_fts f JOIN memories m ON m.rowid = f.rowid"
                    " WHERE memories_fts MATCH ? LIMIT 60",
                    (_fts_quote(_fold_yo(query)),),
                ).fetchall()
            return list(rows)
        except sqlite3.OperationalError as exc:
            logger.debug("memory v2: FTS search failed (%s); using LIKE fallback", exc)
            return None

    def _like_search(self, query: str) -> List[sqlite3.Row]:
        """Substring fallback when FTS5 is unavailable or matched nothing.

        Both sides are е-folded: the column via native replace() (matching
        the FTS triggers), the pattern via _fold_yo — a table scan either
        way, so the extra replace costs nothing asymptotic.
        """
        return self._query(
            "SELECT * FROM memories WHERE ulower(replace(replace(content, 'ё', 'е'), 'Ё', 'Е'))"
            " LIKE ? LIMIT 60",
            (f"%{_fold_yo(query).lower()}%",),
        )

    def _fts_search_any(
        self, stems: List[str], exact_terms: Sequence[str] = (),
    ) -> Optional[List[sqlite3.Row]]:
        """FTS5 any-term OR search; ``None`` → FTS unavailable (fallback).

        Stems are ``\\w+``-only (see :func:`_query_stems`), so the unquoted
        ``stem*`` prefix syntax is safe — no FTS metacharacters can smuggle
        in. Exact short terms are quoted phrases (whole-token match): ``"vpn"``
        must match the token vpn, never prefix-match ``vpnhub``.
        """
        terms = [f"{s}*" for s in stems] + [_fts_quote(t) for t in exact_terms]
        if not terms:
            return None
        match = " OR ".join(terms)
        conn = self._connect()
        try:
            with self._db_lock:
                rows = conn.execute(
                    "SELECT m.* FROM memories_fts f JOIN memories m ON m.rowid = f.rowid"
                    " WHERE memories_fts MATCH ? LIMIT 120",
                    (match,),
                ).fetchall()
            return list(rows)
        except sqlite3.OperationalError as exc:
            logger.debug("memory v2: FTS any-term search failed (%s); LIKE fallback", exc)
            return None

    def _like_search_any(
        self, stems: List[str], exact_terms: Sequence[str] = (),
    ) -> List[sqlite3.Row]:
        """Substring OR fallback for term search (FTS5 unavailable/mismatch).

        The column is е-folded via native replace() (same as the FTS
        triggers); the patterns arrive already folded from the callers.
        """
        patterns = [f"%{s.lower()}%" for s in stems]
        patterns.extend(f"%{t.lower()}%" for t in exact_terms)
        if not patterns:
            return []
        clauses = " OR ".join(
            "ulower(replace(replace(content, 'ё', 'е'), 'Ё', 'Е')) LIKE ?"
            for _ in patterns
        )
        return self._query(
            f"SELECT * FROM memories WHERE ({clauses}) LIMIT 120", tuple(patterns),
        )

    def _find_related_active(
        self, target: str, entry_type: str, content: str, exclude_id: str,
    ) -> List[Dict[str, Any]]:
        """Rank active same-type entries similar to ``content`` — suggest-only.

        Used for the add-time contradiction hint. The 2026-08-30 graph TZ
        killed the old OR-any-word + LIMIT-3-before-ranking shape (a new
        Linux decision got the велотренажёр entry as its top candidate over
        the shared word «решение»). Now: contentful stems → stop-words →
        document-frequency filter over the pool → ≥2 shared stems → Jaccard
        ranking; every candidate carries ``shared_terms`` + ``score`` as
        evidence, and the caller decides — nothing here mutates.
        """
        pool = [
            dict(r) for r in self._query(
                "SELECT id, type, status, importance, created_at, content FROM memories"
                " WHERE target=? AND type=? AND status IN ('active','pinned')"
                " AND id != ?",
                (target, entry_type, exclude_id),
            )
        ]
        if not pool:
            return []
        query_stems = _standing_stems(content)
        if not query_stems:
            return []
        pool_stems = [_standing_stems(str(p["content"] or "")) for p in pool]
        excluded = _df_excluded_stems(pool_stems + [query_stems])
        query_effective = query_stems - excluded
        if not query_effective:
            return []
        scored: List[Tuple[float, Dict[str, Any], List[str]]] = []
        for p, stems in zip(pool, pool_stems):
            effective = stems - excluded
            shared = effective & query_effective
            if len(shared) < _TENSION_MIN_SHARED_WORDS:
                continue
            scored.append((_overlap_score(effective, query_effective), p, sorted(shared)))
        scored.sort(key=lambda item: (-item[0], str(item[1].get("created_at") or ""), item[1]["id"]))
        return [
            {
                "id": p["id"], "type": p["type"], "importance": p["importance"],
                "created_at": p.get("created_at"), "content": p["content"][:160],
                "shared_terms": shared[:8],
                "score": round(score, 3),
            }
            for score, p, shared in scored[:3]
        ]

    def _bump_access(self, row_ids: List[str]) -> None:
        """Record retrieval usage (Phase-2 scoring input)."""
        if not row_ids:
            return

        def _bump(conn: sqlite3.Connection) -> None:
            now = _now()
            for rid in row_ids:
                conn.execute(
                    "UPDATE memories SET access_count = access_count + 1,"
                    " last_accessed_at=? WHERE id=?",
                    (now, rid),
                )

        try:
            self._execute_write(_bump)
        except sqlite3.Error as exc:  # best-effort — never fail a read on stats
            logger.debug("memory v2: access bump failed: %s", exc)


def _is_locked(exc: BaseException) -> bool:
    msg = str(exc).lower()
    return any(marker in msg for marker in _LOCKED_MARKERS)
