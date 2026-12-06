-- Unison: Crowdsourced Lyrics Database Schema
-- Designed for PostgreSQL

-- Public keys table (cryptographic identity)
CREATE TABLE IF NOT EXISTS public_keys (
    key_id TEXT PRIMARY KEY,
    public_key TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

-- Users table (identity + reputation)
CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    key_id TEXT UNIQUE NOT NULL,
    reputation DOUBLE PRECISION DEFAULT 1.0,
    vote_count INTEGER DEFAULT 0,
    avg_vote DOUBLE PRECISION DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

CREATE INDEX IF NOT EXISTS idx_users_key_id ON users(key_id);

-- User-set nickname (overrides generated petname)
ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname_lower TEXT
    GENERATED ALWAYS AS (LOWER(nickname)) STORED;
ALTER TABLE users ADD COLUMN IF NOT EXISTS nickname_updated_at INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_nickname_lower
    ON users(nickname_lower) WHERE nickname_lower IS NOT NULL;

-- Profile picture choice (NULL avatar_type = generated default)
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_type TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_ref TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_updated_at INTEGER;

-- Profile card: banner from a synced song's cover, opt-in Discord name
ALTER TABLE users ADD COLUMN IF NOT EXISTS banner_video_id TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS show_discord BOOLEAN NOT NULL DEFAULT FALSE;

-- Notifications: unread is created_at after notifications_seen_at; Discord DMs are opt-in
ALTER TABLE users ADD COLUMN IF NOT EXISTS notifications_seen_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notify_discord BOOLEAN NOT NULL DEFAULT FALSE;

-- Discord account links (Discord user <-> Better Lyrics key)
CREATE TABLE IF NOT EXISTS discord_links (
    discord_id TEXT PRIMARY KEY,
    key_id TEXT UNIQUE NOT NULL,
    discord_username TEXT,
    linked_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

ALTER TABLE discord_links ADD COLUMN IF NOT EXISTS discord_avatar TEXT;

CREATE INDEX IF NOT EXISTS idx_discord_links_key_id ON discord_links(key_id);

-- Main lyrics table
CREATE TABLE IF NOT EXISTS lyrics (
    id SERIAL PRIMARY KEY,

    -- YouTube video identifier (primary lookup key)
    video_id TEXT NOT NULL,

    -- Metadata for display
    song TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT,
    isrc TEXT,  -- International Standard Recording Code
    duration INTEGER NOT NULL,  -- in seconds

    -- Normalized values for search (lowercase, stripped)
    song_norm TEXT NOT NULL,
    artist_norm TEXT NOT NULL,

    -- Lyrics content (gzip compressed, base64 encoded)
    lyrics TEXT NOT NULL,
    format TEXT CHECK(format IN ('ttml', 'lrc', 'plain')) NOT NULL DEFAULT 'lrc',

    -- Metadata
    language TEXT,
    sync_type TEXT CHECK(sync_type IN ('richsync', 'linesync', 'plain')) NOT NULL DEFAULT 'linesync',

    -- Quality metrics (raw counts)
    score INTEGER DEFAULT 0,
    upvotes INTEGER DEFAULT 0,
    downvotes INTEGER DEFAULT 0,

    -- Reputation-weighted metrics (computed by batch job)
    effective_score DOUBLE PRECISION DEFAULT 0,
    vote_count INTEGER DEFAULT 0,
    diversity_bonus INTEGER DEFAULT 0,
    confidence TEXT CHECK(confidence IN ('low', 'medium', 'high')) DEFAULT 'low',
    score_updated_at INTEGER,

    -- Timestamps
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),

    -- Submitter info
    submitter_id INTEGER REFERENCES users(id)
);

-- Indexes for lookups
CREATE INDEX IF NOT EXISTS idx_lyrics_video_id ON lyrics(video_id);
CREATE INDEX IF NOT EXISTS idx_lyrics_song_artist ON lyrics(song_norm, artist_norm);

-- Votes table (for quality control)
CREATE TABLE IF NOT EXISTS votes (
    id SERIAL PRIMARY KEY,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    vote INTEGER CHECK(vote IN (-1, 1)) NOT NULL,
    is_self_vote INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),

    UNIQUE(lyrics_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_votes_lyrics ON votes(lyrics_id);
CREATE INDEX IF NOT EXISTS idx_votes_user ON votes(user_id);

-- Reports table (for flagging bad lyrics)
CREATE TABLE IF NOT EXISTS reports (
    id SERIAL PRIMARY KEY,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    reason TEXT CHECK(reason IN ('wrong_song', 'bad_sync', 'offensive', 'spam', 'other')) NOT NULL,
    details TEXT,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),

    UNIQUE(lyrics_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_reports_lyrics ON reports(lyrics_id);
CREATE INDEX IF NOT EXISTS idx_lyrics_effective_score ON lyrics(effective_score DESC);

-- Migrations
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS isrc TEXT;
-- Canonical ISRC, same rule as src/utils/isrc.ts; values that are not ISRCs are cleared.
UPDATE lyrics SET isrc = UPPER(REGEXP_REPLACE(NORMALIZE(isrc, NFKC), '[[:space:]-]', '', 'g'))
    WHERE isrc !~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$'
      AND UPPER(REGEXP_REPLACE(NORMALIZE(isrc, NFKC), '[[:space:]-]', '', 'g')) ~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$';
UPDATE lyrics SET isrc = NULL WHERE isrc !~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$';
DROP INDEX IF EXISTS idx_lyrics_isrc;
CREATE INDEX IF NOT EXISTS idx_lyrics_isrc_hash ON lyrics USING HASH (isrc) WHERE isrc IS NOT NULL;

-- Trigram search support
CREATE EXTENSION IF NOT EXISTS pg_trgm;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS album_norm TEXT;
UPDATE lyrics SET album_norm = LOWER(TRIM(album)) WHERE album IS NOT NULL AND album_norm IS NULL;
CREATE INDEX IF NOT EXISTS idx_lyrics_song_norm_trgm ON lyrics USING GIN (song_norm gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_lyrics_artist_norm_trgm ON lyrics USING GIN (artist_norm gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_lyrics_album_norm_trgm ON lyrics USING GIN (album_norm gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_lyrics_song_artist_norm_trgm ON lyrics USING GIN ((song_norm || ' ' || artist_norm) gin_trgm_ops);
-- Vote updates are rarely HOT, so a pending list would grow between vacuums and every search scans it.
ALTER INDEX idx_lyrics_song_norm_trgm SET (fastupdate = off);
ALTER INDEX idx_lyrics_artist_norm_trgm SET (fastupdate = off);
ALTER INDEX idx_lyrics_album_norm_trgm SET (fastupdate = off);
ALTER INDEX idx_lyrics_song_artist_norm_trgm SET (fastupdate = off);

-- Full-text search on lyrics content
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS lyrics_text_search tsvector;
CREATE INDEX IF NOT EXISTS idx_lyrics_text_search ON lyrics USING GIN (lyrics_text_search);

-- Multi-variant lyrics: allow multiple entries per video_id
-- Drop the unique constraint so multiple submissions can coexist
ALTER TABLE lyrics DROP CONSTRAINT IF EXISTS lyrics_video_id_key;

-- Drop the unique submitter constraint (users can submit multiple variants, capped in app logic)
DROP INDEX IF EXISTS idx_lyrics_video_submitter;

-- Composite index for efficient "best variant" lookups
CREATE INDEX IF NOT EXISTS idx_lyrics_video_id_ranking
    ON lyrics(video_id, effective_score DESC);

-- Per-variant multi-video linking: a lyric serves its home lyrics.video_id plus every id here.
CREATE TABLE IF NOT EXISTS lyrics_video_ids (
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    video_id TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INT),
    PRIMARY KEY (lyrics_id, video_id)
);
CREATE INDEX IF NOT EXISTS idx_lvi_video_id ON lyrics_video_ids(video_id);

-- Soft delete for submissions: preserves vote/reputation signal
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS deleted_at INTEGER;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS deleted_by_user_id INTEGER REFERENCES users(id);
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS deleted_by_role TEXT
    CHECK (deleted_by_role IN ('submitter', 'admin'));
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS deletion_reason TEXT;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'lyrics_deleted_by_role_check'
          AND pg_get_constraintdef(oid) LIKE '%system%'
    ) THEN
        ALTER TABLE lyrics DROP CONSTRAINT IF EXISTS lyrics_deleted_by_role_check;
        ALTER TABLE lyrics ADD CONSTRAINT lyrics_deleted_by_role_check
            CHECK (deleted_by_role IN ('submitter', 'admin', 'system'));
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.table_constraints
        WHERE constraint_name = 'lyrics_deletion_consistency'
    ) THEN
        ALTER TABLE lyrics ADD CONSTRAINT lyrics_deletion_consistency CHECK (
            (deleted_at IS NULL AND deleted_by_user_id IS NULL AND deleted_by_role IS NULL)
            OR (deleted_at IS NOT NULL AND deleted_by_user_id IS NOT NULL AND deleted_by_role IS NOT NULL)
        );
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_lyrics_active ON lyrics(id) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_lyrics_submitter_created
    ON lyrics(submitter_id, created_at DESC)
    WHERE deleted_at IS NULL;

-- Reputation penalty idempotency: tracks whether the auto-hide / dirty-delete
-- penalty has already been applied for this row.
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS reputation_penalized BOOLEAN DEFAULT FALSE;

ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS loyal_only BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS score_gen BIGINT NOT NULL DEFAULT 0;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS score_done_gen BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_lyrics_score_stale ON lyrics(id) WHERE score_gen <> score_done_gen;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS vote_hidden_since INTEGER;

-- Language detection metadata.
-- `language` keeps its semantic meaning (NULL = unknown).
-- `language_source` records whether the language came from the submitter or
-- from the detection service ('submitter' or 'detector'). NULL means we never
-- looked at it (legacy rows).
-- `language_detector_version` records the version of the detection pipeline.
-- NULL means the detector was unreachable when the row was last touched, so
-- the backfill should retry. Non-NULL with the current version means the row
-- is up to date.
-- `language_detection_attempted_at` records the last attempt timestamp for
-- observability.
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS language_source TEXT
    CHECK (language_source IS NULL OR language_source IN ('submitter', 'detector'));
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS language_detector_version SMALLINT;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS language_detection_attempted_at TIMESTAMPTZ;

-- Index for backfill sweep: pick up rows where detector wasn't authoritative.
CREATE INDEX IF NOT EXISTS idx_lyrics_language_backfill
    ON lyrics(id)
    WHERE COALESCE(language_source, 'detector') <> 'submitter'
      AND deleted_at IS NULL;

-- Lyrics requests: demand signal for songs missing synced lyrics
CREATE TABLE IF NOT EXISTS requested_songs (
    video_id TEXT PRIMARY KEY,
    song TEXT NOT NULL,
    artist TEXT NOT NULL,
    thumbnail_url TEXT,
    first_requested_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    last_requested_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

CREATE TABLE IF NOT EXISTS lyrics_requests (
    id BIGSERIAL PRIMARY KEY,
    video_id TEXT NOT NULL REFERENCES requested_songs(video_id) ON DELETE CASCADE,
    requester_id TEXT NOT NULL,
    requester_type TEXT CHECK(requester_type IN ('extension', 'discord')) NOT NULL DEFAULT 'extension',
    weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),

    UNIQUE(video_id, requester_id, requester_type)
);

CREATE INDEX IF NOT EXISTS idx_lyrics_requests_created ON lyrics_requests(created_at);

-- Request fulfillments: recognition when a synced submission fills demand
CREATE TABLE IF NOT EXISTS request_fulfillments (
    id BIGSERIAL PRIMARY KEY,
    video_id TEXT NOT NULL,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    submitter_id INTEGER REFERENCES users(id),
    demand_snapshot DOUBLE PRECISION NOT NULL,
    request_count_snapshot INTEGER NOT NULL,
    fulfilled_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

CREATE INDEX IF NOT EXISTS idx_request_fulfillments_submitter
    ON request_fulfillments(submitter_id);
CREATE INDEX IF NOT EXISTS idx_request_fulfillments_video_fulfilled
    ON request_fulfillments(video_id, fulfilled_at DESC);
CREATE INDEX IF NOT EXISTS idx_request_fulfillments_lyrics
    ON request_fulfillments(lyrics_id);

-- Translation cache: durable per-song translation + romanization from the Google
-- lyrics_translate proxy, keyed so Google is hit at most once per unique song+language
CREATE TABLE IF NOT EXISTS translation_cache (
    id                    BIGSERIAL PRIMARY KEY,
    lyrics_hash           TEXT        NOT NULL,
    from_lang             TEXT        NOT NULL,
    to_lang               TEXT        NOT NULL,
    provider              TEXT        NOT NULL DEFAULT 'google-lyrics-translate',
    video_id              TEXT,
    line_count            INT         NOT NULL,
    detected_source_lang  TEXT,
    has_romanization      BOOLEAN     NOT NULL DEFAULT FALSE,
    is_negative           BOOLEAN     NOT NULL DEFAULT FALSE,
    source_lines          JSONB       NOT NULL,
    lines                 JSONB       NOT NULL,
    google_version        TEXT,
    google_id             TEXT,
    google_token          TEXT,
    http_status           INT,
    raw_payload           TEXT,
    parser_version        INT         NOT NULL,
    failure_count         INT         NOT NULL DEFAULT 0,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at            TIMESTAMPTZ NOT NULL,

    UNIQUE (lyrics_hash, from_lang, to_lang, provider)
);

ALTER TABLE translation_cache ADD COLUMN IF NOT EXISTS failure_count INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS translation_cache_expires_idx ON translation_cache (expires_at);
CREATE INDEX IF NOT EXISTS translation_cache_video_idx   ON translation_cache (video_id);
CREATE INDEX IF NOT EXISTS translation_cache_to_lang_idx ON translation_cache (to_lang);

CREATE TABLE IF NOT EXISTS migration_requests (
    id BIGSERIAL PRIMARY KEY,
    session_id TEXT,
    discord_id TEXT NOT NULL,
    old_key TEXT NOT NULL,
    new_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('preview', 'committed', 'failed')),
    moved_submissions INTEGER NOT NULL DEFAULT 0,
    moved_votes INTEGER NOT NULL DEFAULT 0,
    moved_reports INTEGER NOT NULL DEFAULT 0,
    moved_fulfillments INTEGER NOT NULL DEFAULT 0,
    collisions_dropped INTEGER NOT NULL DEFAULT 0,
    snapshot JSONB,
    error TEXT,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

CREATE INDEX IF NOT EXISTS idx_migration_requests_discord ON migration_requests(discord_id);

-- ---- gamified reputation ----

CREATE TABLE IF NOT EXISTS contribution_events (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    delta INTEGER NOT NULL,
    kind TEXT NOT NULL,
    ref_type TEXT NOT NULL DEFAULT '',
    ref_id INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    UNIQUE(user_id, kind, ref_type, ref_id)
);

CREATE TABLE IF NOT EXISTS badge_awards (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    badge_key TEXT NOT NULL,
    tier INTEGER,
    awarded_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    context TEXT,
    UNIQUE(user_id, badge_key)
);

CREATE TABLE IF NOT EXISTS committee_members (
    user_id INTEGER PRIMARY KEY REFERENCES users(id),
    added_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    added_by TEXT
);

CREATE TABLE IF NOT EXISTS boosts (
    id SERIAL PRIMARY KEY,
    booster_id INTEGER NOT NULL REFERENCES users(id),
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_boosts_active_lyric
    ON boosts(lyrics_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_boosts_booster ON boosts(booster_id);

CREATE TABLE IF NOT EXISTS rejections (
    id SERIAL PRIMARY KEY,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    rejected_by INTEGER NOT NULL REFERENCES users(id),
    rejected_at INTEGER NOT NULL,
    note TEXT,
    revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rejections_active
    ON rejections(lyrics_id) WHERE revoked_at IS NULL;
-- NULL on a revoked row is a legacy undo; 'edited' lapses when the lyrics change, not a council action.
ALTER TABLE rejections ADD COLUMN IF NOT EXISTS revoke_reason TEXT
    CHECK (revoke_reason IN ('undo', 'edited'));

ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS committee_approved_at INTEGER;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS committee_approved_by INTEGER REFERENCES users(id);
CREATE INDEX IF NOT EXISTS idx_lyrics_sealed
    ON lyrics(committee_approved_at DESC)
    WHERE committee_approved_at IS NOT NULL AND deleted_at IS NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS featured_badges TEXT;

-- Shadowban: every lyric by a banned user is hidden, nothing is deleted
ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_users_banned ON users(id) WHERE banned_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at);
ALTER TABLE users ADD COLUMN IF NOT EXISTS votes_discounted_at INTEGER;

-- ---- council entry exam ----
-- Table structure only; question content and answer keys live only in seeded rows.

CREATE TABLE IF NOT EXISTS exam_question (
    id SERIAL PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('timing', 'mcq', 'scenario')),
    category TEXT NOT NULL,
    prompt TEXT NOT NULL,
    assets JSONB,
    choices JSONB,
    answer_key JSONB NOT NULL,
    weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    steps JSONB,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    updated_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

CREATE INDEX IF NOT EXISTS idx_exam_question_pool
    ON exam_question(category) WHERE active = TRUE;

CREATE TABLE IF NOT EXISTS exam_session (
    id BIGSERIAL PRIMARY KEY,
    key_id TEXT NOT NULL,
    discord_id TEXT,
    state TEXT NOT NULL DEFAULT 'in_progress'
        CHECK (state IN ('in_progress', 'pending_review', 'failed', 'approved', 'rejected')),
    token_hash TEXT,
    score DOUBLE PRECISION,
    max_score DOUBLE PRECISION,
    cutoff DOUBLE PRECISION,
    seed BIGINT NOT NULL,
    is_dev BOOLEAN NOT NULL DEFAULT FALSE,
    started_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    exam_started_at INTEGER,
    expires_at INTEGER NOT NULL,
    submitted_at INTEGER,
    decided_at INTEGER,
    decided_by_discord_id TEXT
);

-- Stamped on first Begin (not at mint) so the clock anchors there and resumes on reload.
ALTER TABLE exam_session ADD COLUMN IF NOT EXISTS exam_started_at INTEGER;

-- DB backstop for one open real attempt per account; retakes after a cooldown add rows, dev sessions are exempt.
DROP INDEX IF EXISTS idx_exam_session_one_per_account;
CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_session_one_open_per_account
    ON exam_session(key_id) WHERE is_dev = FALSE AND state = 'in_progress';
CREATE INDEX IF NOT EXISTS idx_exam_session_key ON exam_session(key_id, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exam_session_token
    ON exam_session(token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_exam_session_state ON exam_session(state);
CREATE INDEX IF NOT EXISTS idx_exam_session_discord ON exam_session(discord_id);

CREATE TABLE IF NOT EXISTS exam_session_question (
    id BIGSERIAL PRIMARY KEY,
    session_id BIGINT NOT NULL REFERENCES exam_session(id) ON DELETE CASCADE,
    question_id INTEGER NOT NULL REFERENCES exam_question(id),
    position INTEGER NOT NULL,
    answer JSONB,
    awarded_points DOUBLE PRECISION,
    max_points DOUBLE PRECISION,

    UNIQUE(session_id, question_id),
    UNIQUE(session_id, position)
);

CREATE INDEX IF NOT EXISTS idx_exam_session_question_session
    ON exam_session_question(session_id);

CREATE TABLE IF NOT EXISTS song_artwork (
    video_id TEXT PRIMARY KEY,
    artwork_url TEXT,
    checked_at BIGINT NOT NULL DEFAULT 0
);
-- Our CDN copy of YouTube Music art, served when Google rate-limits the original.
ALTER TABLE song_artwork ADD COLUMN IF NOT EXISTS fallback_url TEXT;
ALTER TABLE song_artwork ADD COLUMN IF NOT EXISTS fallback_bytes INTEGER;
ALTER TABLE song_artwork ADD COLUMN IF NOT EXISTS served_at BIGINT;
CREATE INDEX IF NOT EXISTS idx_song_artwork_fallback_served
    ON song_artwork (served_at NULLS FIRST) WHERE fallback_url IS NOT NULL;

CREATE TABLE IF NOT EXISTS avatar_presets (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    file TEXT NOT NULL UNIQUE,
    created_by TEXT,
    created_at BIGINT NOT NULL DEFAULT 0
);
ALTER TABLE avatar_presets ADD COLUMN IF NOT EXISTS published_at BIGINT;

-- ---- lyric revisions ----
-- Edit history. The lyrics content columns cache the live revision.

CREATE TABLE IF NOT EXISTS lyric_revisions (
    id SERIAL PRIMARY KEY,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    rev_no INTEGER NOT NULL,
    lyrics TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('ttml', 'lrc', 'plain')),
    sync_type TEXT NOT NULL CHECK (sync_type IN ('richsync', 'linesync', 'plain')),
    language TEXT,
    isrc TEXT,
    content_hash TEXT NOT NULL,
    author_id INTEGER REFERENCES users(id),
    status TEXT NOT NULL
        CHECK (status IN ('live', 'past', 'pending', 'superseded', 'rejected', 'withdrawn')),
    pending_reason TEXT
        CHECK (pending_reason IN ('sealed', 'flagged', 'large_text_drift', 'large_timing_drift')),
    text_drift DOUBLE PRECISION NOT NULL DEFAULT 0,
    timing_drift DOUBLE PRECISION NOT NULL DEFAULT 0,
    jev_probability DOUBLE PRECISION,
    reverts_revision_id INTEGER REFERENCES lyric_revisions(id),
    reviewed_by INTEGER REFERENCES users(id),
    reviewed_at INTEGER,
    review_note TEXT,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    UNIQUE (lyrics_id, rev_no)
);
UPDATE lyric_revisions SET isrc = UPPER(REGEXP_REPLACE(NORMALIZE(isrc, NFKC), '[[:space:]-]', '', 'g'))
    WHERE isrc !~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$'
      AND UPPER(REGEXP_REPLACE(NORMALIZE(isrc, NFKC), '[[:space:]-]', '', 'g')) ~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$';
UPDATE lyric_revisions SET isrc = NULL WHERE isrc !~ '^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'lyric_revisions_pending_reason_check'
            AND pg_get_constraintdef(oid) LIKE '%suggested%'
    ) THEN
        ALTER TABLE lyric_revisions DROP CONSTRAINT IF EXISTS lyric_revisions_pending_reason_check;
        ALTER TABLE lyric_revisions ADD CONSTRAINT lyric_revisions_pending_reason_check
            CHECK (pending_reason IN
                ('sealed', 'flagged', 'large_text_drift', 'large_timing_drift', 'suggested'));
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_lyric_revisions_one_live
    ON lyric_revisions(lyrics_id) WHERE status = 'live';
CREATE UNIQUE INDEX IF NOT EXISTS idx_lyric_revisions_one_pending
    ON lyric_revisions(lyrics_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_lyric_revisions_author_created
    ON lyric_revisions(author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_lyric_revisions_pending_created
    ON lyric_revisions(created_at) WHERE status = 'pending';

-- Backfill only on first add, so a rerun never restores an album a revision cleared.
-- album_known stays FALSE on rows written by code that predates the album column.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
            AND table_name = 'lyric_revisions' AND column_name = 'album'
    ) THEN
        ALTER TABLE lyric_revisions ADD COLUMN album TEXT;
        UPDATE lyric_revisions r SET album = l.album FROM lyrics l WHERE l.id = r.lyrics_id;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema()
            AND table_name = 'lyric_revisions' AND column_name = 'album_known'
    ) THEN
        ALTER TABLE lyric_revisions ADD COLUMN album_known BOOLEAN NOT NULL DEFAULT TRUE;
        ALTER TABLE lyric_revisions ALTER COLUMN album_known SET DEFAULT FALSE;
    END IF;
END $$;

ALTER TABLE lyric_revisions ADD COLUMN IF NOT EXISTS author_note TEXT;

ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS current_revision_id INTEGER
    REFERENCES lyric_revisions(id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS anchor_revision_id INTEGER
    REFERENCES lyric_revisions(id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX IF NOT EXISTS idx_lyrics_without_revision
    ON lyrics(id) WHERE current_revision_id IS NULL;

-- Edit-as-variant lineage, replaced by lyric_revisions. Prod had no rows using it.
ALTER TABLE lyrics DROP COLUMN IF EXISTS parent_id;

-- ---- council dashboard ----

ALTER TABLE committee_members ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS council_bookmarks (
    id SERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    item_type TEXT NOT NULL CHECK (item_type IN ('seal', 'edit')),
    item_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    released_at INTEGER,
    release_reason TEXT CHECK (release_reason IN ('released', 'decided'))
);
CREATE INDEX IF NOT EXISTS idx_council_bookmarks_open
    ON council_bookmarks(item_type, item_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_council_bookmarks_user_open
    ON council_bookmarks(user_id) WHERE released_at IS NULL;

CREATE TABLE IF NOT EXISTS council_events (
    id SERIAL PRIMARY KEY,
    actor_id INTEGER REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN (
        'seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject',
        'bookmark', 'release', 'member_add', 'member_remove',
        'applicant_approve', 'applicant_reject',
        'metadata_propose', 'metadata_approve', 'metadata_reject',
        'flag_remove', 'flag_keep')),
    source TEXT NOT NULL CHECK (source IN ('web', 'discord', 'admin')),
    lyrics_id INTEGER REFERENCES lyrics(id) ON DELETE CASCADE,
    ref_id BIGINT,
    subject_user_id INTEGER REFERENCES users(id),
    note TEXT,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);
CREATE INDEX IF NOT EXISTS idx_council_events_created ON council_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_council_events_actor ON council_events(actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_council_events_lyric ON council_events(lyrics_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_council_events_decision_ref ON council_events(kind, ref_id)
    WHERE kind IN ('seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject');

CREATE TABLE IF NOT EXISTS applicant_opinions (
    exam_session_id BIGINT NOT NULL REFERENCES exam_session(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id),
    stance TEXT NOT NULL CHECK (stance IN ('support', 'object')),
    note TEXT,
    updated_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    PRIMARY KEY (exam_session_id, user_id)
);

ALTER TABLE exam_session ADD COLUMN IF NOT EXISTS decided_by_user_id INTEGER REFERENCES users(id);

-- ---- council metadata edits ----

-- The inline CHECK above only reaches new databases, so existing ones get it replaced once.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'council_events_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%metadata_propose%'
    ) THEN
        ALTER TABLE council_events DROP CONSTRAINT IF EXISTS council_events_kind_check;
        ALTER TABLE council_events ADD CONSTRAINT council_events_kind_check CHECK (kind IN (
            'seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject',
            'bookmark', 'release', 'member_add', 'member_remove',
            'applicant_approve', 'applicant_reject',
            'metadata_propose', 'metadata_approve', 'metadata_reject'));
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS metadata_proposals (
    id SERIAL PRIMARY KEY,
    video_id TEXT NOT NULL,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    proposer_id INTEGER NOT NULL REFERENCES users(id),
    song TEXT NOT NULL,
    artist TEXT NOT NULL,
    album TEXT,
    before_song TEXT NOT NULL,
    before_artist TEXT NOT NULL,
    before_album TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'passed', 'rejected')),
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    decided_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_metadata_proposals_one_open
    ON metadata_proposals(video_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_metadata_proposals_passed
    ON metadata_proposals(video_id, decided_at DESC) WHERE status = 'passed';

CREATE TABLE IF NOT EXISTS metadata_votes (
    proposal_id INTEGER NOT NULL REFERENCES metadata_proposals(id) ON DELETE CASCADE,
    voter_id INTEGER NOT NULL REFERENCES users(id),
    approve BOOLEAN NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    PRIMARY KEY (proposal_id, voter_id)
);

-- Tagalog's canonical code is fil; the language detector stored tl before it normalized its output.
UPDATE lyrics SET language = 'fil' WHERE language = 'tl';
UPDATE lyric_revisions SET language = 'fil' WHERE language = 'tl';

-- ---- council flags ----

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'council_events_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%flag_remove%'
    ) THEN
        ALTER TABLE council_events DROP CONSTRAINT IF EXISTS council_events_kind_check;
        ALTER TABLE council_events ADD CONSTRAINT council_events_kind_check CHECK (kind IN (
            'seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject',
            'bookmark', 'release', 'member_add', 'member_remove',
            'applicant_approve', 'applicant_reject',
            'metadata_propose', 'metadata_approve', 'metadata_reject',
            'flag_remove', 'flag_keep'));
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS report_cases (
    id SERIAL PRIMARY KEY,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'removed', 'kept', 'lapsed')),
    opened_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    decided_at INTEGER
);
ALTER TABLE report_cases ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'reports'
    CHECK (source IN ('reports', 'votes'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_report_cases_one_open_source
    ON report_cases(lyrics_id, source) WHERE status = 'open';
DROP INDEX IF EXISTS idx_report_cases_one_open;
CREATE INDEX IF NOT EXISTS idx_report_cases_kept
    ON report_cases(lyrics_id, decided_at DESC) WHERE status = 'kept';

CREATE TABLE IF NOT EXISTS report_case_votes (
    case_id INTEGER NOT NULL REFERENCES report_cases(id) ON DELETE CASCADE,
    voter_id INTEGER NOT NULL REFERENCES users(id),
    remove BOOLEAN NOT NULL,
    note TEXT,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    PRIMARY KEY (case_id, voter_id)
);

-- ---- vote integrity ----

CREATE TABLE IF NOT EXISTS ban_settlements (
    lyrics_id INTEGER PRIMARY KEY REFERENCES lyrics(id) ON DELETE CASCADE,
    confidence_before TEXT NOT NULL CHECK (confidence_before IN ('low', 'medium', 'high')),
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    banned_vote_since INTEGER,
    settled_at INTEGER,
    revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ban_settlements_unsettled
    ON ban_settlements(lyrics_id) WHERE settled_at IS NULL;

CREATE TABLE IF NOT EXISTS vote_strikes (
    id SERIAL PRIMARY KEY,
    submitter_id INTEGER NOT NULL REFERENCES users(id),
    kind TEXT NOT NULL CHECK (kind IN ('ring', 'serial', 'both', 'rival')),
    detected_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    key_count INTEGER NOT NULL,
    vote_count INTEGER NOT NULL,
    repeat BOOLEAN NOT NULL,
    backfill BOOLEAN NOT NULL,
    xp_revoked INTEGER NOT NULL DEFAULT 0,
    undone_at INTEGER,
    undone_by INTEGER REFERENCES users(id),
    CHECK (NOT (repeat AND backfill))
);
CREATE INDEX IF NOT EXISTS idx_vote_strikes_submitter ON vote_strikes(submitter_id, detected_at DESC);
ALTER TABLE vote_strikes ADD COLUMN IF NOT EXISTS settled_at INTEGER;
ALTER TABLE vote_strikes ADD COLUMN IF NOT EXISTS evidence_until INTEGER;
CREATE INDEX IF NOT EXISTS idx_vote_strikes_unsettled ON vote_strikes(id)
    WHERE settled_at IS NULL AND undone_at IS NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS vote_strike_id INTEGER REFERENCES vote_strikes(id);
CREATE INDEX IF NOT EXISTS idx_users_vote_strike ON users(vote_strike_id) WHERE vote_strike_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_votes_created ON votes(created_at);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'vote_strikes_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%rival%'
    ) THEN
        ALTER TABLE vote_strikes DROP CONSTRAINT IF EXISTS vote_strikes_kind_check;
        ALTER TABLE vote_strikes ADD CONSTRAINT vote_strikes_kind_check
            CHECK (kind IN ('ring', 'serial', 'both', 'rival'));
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'council_events_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%vote_strike%'
    ) THEN
        ALTER TABLE council_events DROP CONSTRAINT IF EXISTS council_events_kind_check;
        ALTER TABLE council_events ADD CONSTRAINT council_events_kind_check CHECK (kind IN (
            'seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject',
            'bookmark', 'release', 'member_add', 'member_remove',
            'applicant_approve', 'applicant_reject',
            'metadata_propose', 'metadata_approve', 'metadata_reject',
            'flag_remove', 'flag_keep', 'vote_strike', 'vote_strike_undo'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'council_events_source_check'
            AND pg_get_constraintdef(oid) LIKE '%system%'
    ) THEN
        ALTER TABLE council_events DROP CONSTRAINT IF EXISTS council_events_source_check;
        ALTER TABLE council_events ADD CONSTRAINT council_events_source_check
            CHECK (source IN ('web', 'discord', 'admin', 'system'));
    END IF;
END $$;

-- ---- standing ----

-- Keeps existing hides when this deploys before the previous boot sync ever ran.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'standing_at'
    ) THEN
        UPDATE lyrics SET vote_hidden_since = EXTRACT(EPOCH FROM NOW())::INTEGER
        WHERE deleted_at IS NULL AND vote_hidden_since IS NULL AND (
            (vote_count >= 3 AND downvotes >= 0.8 * vote_count AND effective_score < -0.5)
            OR (vote_count >= 2 AND downvotes = vote_count
                AND EXTRACT(EPOCH FROM NOW())::INTEGER - created_at >= 259200)
        );
    END IF;
END $$;

ALTER TABLE votes ADD COLUMN IF NOT EXISTS first_cast_at INTEGER;
ALTER TABLE votes ALTER COLUMN first_cast_at SET DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER);
UPDATE votes SET first_cast_at = created_at WHERE first_cast_at IS NULL;
ALTER TABLE votes ALTER COLUMN first_cast_at SET NOT NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS standing_at INTEGER;

ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS standing_up INTEGER NOT NULL DEFAULT 0;
-- Kish effective sample size of the counted votes, (Σw)² / Σw², which the ranking's vote term uses so a
-- few heavy-weight voters do not look like many. NULL until the lyric is next rescored (or backfilled);
-- readers fall back to vote_count.
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS effective_votes DOUBLE PRECISION;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS standing_down INTEGER NOT NULL DEFAULT 0;

ALTER TABLE votes ADD COLUMN IF NOT EXISTS counts_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_votes_counts_at ON votes(counts_at) WHERE counts_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_votes_upvote_cast ON votes(created_at, lyrics_id, user_id) INCLUDE (counts_at)
    WHERE vote = 1 AND is_self_vote = 0;

CREATE TABLE IF NOT EXISTS vote_budget_ledger (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    lyrics_id INTEGER NOT NULL REFERENCES lyrics(id) ON DELETE CASCADE,
    direction SMALLINT NOT NULL CHECK (direction IN (-1, 1)),
    first_at INTEGER NOT NULL,
    counts_at INTEGER,
    PRIMARY KEY (user_id, lyrics_id, direction)
);
CREATE INDEX IF NOT EXISTS idx_vote_budget_ledger_window ON vote_budget_ledger(user_id, direction, first_at);
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS council_hidden_at INTEGER;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS vote_unhidden_at INTEGER;
ALTER TABLE lyrics ADD COLUMN IF NOT EXISTS vote_last_hidden_since INTEGER;

CREATE TABLE IF NOT EXISTS boot_tasks (
    name TEXT PRIMARY KEY,
    done_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);

-- On a live lyric the flag only ever meant a vote hide, which the derived term now charges from 24h.
UPDATE lyrics SET reputation_penalized = FALSE,
    vote_hidden_since = CASE WHEN vote_hidden_since IS NOT NULL
        THEN LEAST(vote_hidden_since, EXTRACT(EPOCH FROM NOW())::INTEGER - 86400) END
WHERE deleted_at IS NULL AND reputation_penalized;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'report_cases_status_check'
            AND pg_get_constraintdef(oid) LIKE '%lapsed%'
    ) THEN
        ALTER TABLE report_cases DROP CONSTRAINT IF EXISTS report_cases_status_check;
        ALTER TABLE report_cases ADD CONSTRAINT report_cases_status_check
            CHECK (status IN ('open', 'removed', 'kept', 'lapsed'));
    END IF;
END $$;

-- ---- vote cases ----

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'report_cases_status_check'
            AND pg_get_constraintdef(oid) LIKE '%hidden%'
    ) THEN
        ALTER TABLE report_cases DROP CONSTRAINT IF EXISTS report_cases_status_check;
        ALTER TABLE report_cases ADD CONSTRAINT report_cases_status_check
            CHECK (status IN ('open', 'removed', 'kept', 'lapsed', 'hidden'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'council_events_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%vote_case_hide%'
    ) THEN
        ALTER TABLE council_events DROP CONSTRAINT IF EXISTS council_events_kind_check;
        ALTER TABLE council_events ADD CONSTRAINT council_events_kind_check CHECK (kind IN (
            'seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject',
            'bookmark', 'release', 'member_add', 'member_remove',
            'applicant_approve', 'applicant_reject',
            'metadata_propose', 'metadata_approve', 'metadata_reject',
            'flag_remove', 'flag_keep', 'vote_strike', 'vote_strike_undo',
            'vote_case_hide', 'vote_case_keep'));
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS notifications (
    id BIGSERIAL PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    ref_id BIGINT NOT NULL,
    actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    lyrics_id INTEGER REFERENCES lyrics(id) ON DELETE CASCADE,
    data JSONB NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    discord_sent_at INTEGER,
    UNIQUE (user_id, kind, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_discord_queue ON notifications (created_at) WHERE discord_sent_at IS NULL;

-- ---- vote cohorts ----

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'vote_strikes_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%clique%'
    ) THEN
        ALTER TABLE vote_strikes DROP CONSTRAINT IF EXISTS vote_strikes_kind_check;
        ALTER TABLE vote_strikes ADD CONSTRAINT vote_strikes_kind_check
            CHECK (kind IN ('ring', 'serial', 'both', 'rival', 'cohort', 'clique'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'council_events_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%vote_held_ban%'
    ) THEN
        ALTER TABLE council_events DROP CONSTRAINT IF EXISTS council_events_kind_check;
        ALTER TABLE council_events ADD CONSTRAINT council_events_kind_check CHECK (kind IN (
            'seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject',
            'bookmark', 'release', 'member_add', 'member_remove',
            'applicant_approve', 'applicant_reject',
            'metadata_propose', 'metadata_approve', 'metadata_reject',
            'flag_remove', 'flag_keep', 'vote_strike', 'vote_strike_undo',
            'vote_case_hide', 'vote_case_keep',
            'vote_cohort', 'vote_clique', 'vote_held_ban'));
    END IF;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'vote_strikes_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%upload_cohort%'
    ) THEN
        ALTER TABLE vote_strikes DROP CONSTRAINT IF EXISTS vote_strikes_kind_check;
        ALTER TABLE vote_strikes ADD CONSTRAINT vote_strikes_kind_check
            CHECK (kind IN ('ring', 'serial', 'both', 'rival', 'cohort', 'clique', 'upload_cohort'));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'council_events_kind_check'
            AND pg_get_constraintdef(oid) LIKE '%upload_cohort%'
    ) THEN
        ALTER TABLE council_events DROP CONSTRAINT IF EXISTS council_events_kind_check;
        ALTER TABLE council_events ADD CONSTRAINT council_events_kind_check CHECK (kind IN (
            'seal', 'unseal', 'reject', 'unreject', 'edit_approve', 'edit_reject',
            'bookmark', 'release', 'member_add', 'member_remove',
            'applicant_approve', 'applicant_reject',
            'metadata_propose', 'metadata_approve', 'metadata_reject',
            'flag_remove', 'flag_keep', 'vote_strike', 'vote_strike_undo',
            'vote_case_hide', 'vote_case_keep',
            'vote_cohort', 'vote_clique', 'vote_held_ban', 'upload_cohort'));
    END IF;
END $$;

ALTER TABLE vote_strikes ADD COLUMN IF NOT EXISTS evidence JSONB;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_cohort_id INTEGER REFERENCES vote_strikes(id);
CREATE INDEX IF NOT EXISTS idx_users_ban_cohort ON users(ban_cohort_id) WHERE ban_cohort_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS vote_strike_holds (
    strike_id INTEGER NOT NULL REFERENCES vote_strikes(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (strike_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_vote_strike_holds_user ON vote_strike_holds(user_id);
ALTER TABLE vote_strike_holds ADD COLUMN IF NOT EXISTS acted BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE vote_strike_holds ADD COLUMN IF NOT EXISTS released BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE vote_strike_holds ADD COLUMN IF NOT EXISTS acted_at INTEGER;
ALTER TABLE vote_strike_holds ADD COLUMN IF NOT EXISTS released_at INTEGER;

CREATE TABLE IF NOT EXISTS key_origins (
    key_id TEXT PRIMARY KEY,
    ip_hash TEXT,
    asn BIGINT,
    edge BOOLEAN,
    seen_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);
CREATE INDEX IF NOT EXISTS idx_key_origins_seen ON key_origins(seen_at);
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_name = 'key_origins' AND column_name = 'asn' AND data_type = 'integer') THEN
        ALTER TABLE key_origins ALTER COLUMN asn TYPE BIGINT;
    END IF;
END $$;

ALTER TABLE users ADD COLUMN IF NOT EXISTS ban_source TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS auto_action_cleared_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_users_ban_source ON users(ban_source, banned_at) WHERE ban_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_reports_user ON reports(user_id);

CREATE TABLE IF NOT EXISTS supporters (
    id SERIAL PRIMARY KEY,
    bmc_membership_id TEXT NOT NULL UNIQUE,
    supporter_email TEXT,
    supporter_name TEXT,
    level_name TEXT,
    status TEXT NOT NULL,
    started_at INTEGER,
    current_period_end INTEGER,
    event_at INTEGER NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER)
);
CREATE INDEX IF NOT EXISTS idx_supporters_user ON supporters(user_id) WHERE user_id IS NOT NULL;

-- Identity v2 (docs/identity-v2.md): P-384 + ML-DSA-65 keys bound to an identity's key_id
CREATE TABLE IF NOT EXISTS identity_device_keys (
    device_key_id TEXT PRIMARY KEY,
    key_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('device', 'export')),
    label TEXT,
    ec_public_key TEXT NOT NULL,
    pq_public_key TEXT NOT NULL,
    bound_via TEXT NOT NULL CHECK (bound_via IN ('p256', 'new', 'device', 'export', 'admin')),
    vouched_by TEXT,
    bound_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    -- When the P-256 voucher at the root of this key's chain of bindings was used. Copied from the
    -- voucher on device/export binds, so the P-256 distrust rule reaches every key it led to.
    p256_bound_at INTEGER,
    bound_ip_hash TEXT,
    bound_asn BIGINT,
    last_used_at INTEGER,
    revoked_at INTEGER,
    revoked_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_identity_device_keys_key ON identity_device_keys(key_id);
CREATE INDEX IF NOT EXISTS idx_identity_device_keys_revoked ON identity_device_keys(revoked_at)
    WHERE revoked_at IS NOT NULL;

-- Crowd-ranked lyric sources: votes on what other providers serve, keyed by a client fingerprint.
-- These rows never hold lyrics, so they stay out of the dump, search, the feed and the leaderboards.
CREATE TABLE IF NOT EXISTS provider_entries (
    id SERIAL PRIMARY KEY,
    video_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    providers TEXT[] NOT NULL,
    sync_type TEXT NOT NULL CHECK (sync_type IN ('syllable', 'word', 'line', 'unsynced')),
    line_count INTEGER NOT NULL,
    upvotes INTEGER NOT NULL DEFAULT 0,
    downvotes INTEGER NOT NULL DEFAULT 0,
    vote_count INTEGER NOT NULL DEFAULT 0,
    effective_score DOUBLE PRECISION NOT NULL DEFAULT 0,
    -- Kish effective sample size of the counted votes; see lyrics.effective_votes.
    effective_votes DOUBLE PRECISION NOT NULL DEFAULT 0,
    confidence TEXT NOT NULL DEFAULT 'low' CHECK (confidence IN ('low', 'medium', 'high')),
    standing_up INTEGER NOT NULL DEFAULT 0,
    standing_down INTEGER NOT NULL DEFAULT 0,
    score_gen BIGINT NOT NULL DEFAULT 0,
    score_done_gen BIGINT NOT NULL DEFAULT 0,
    score_updated_at INTEGER,
    vote_hidden_since INTEGER,
    report_hidden_at INTEGER,
    first_seen_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    -- The key whose vote or report created the entry, for its daily cap on new entries.
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    -- blf1 fingerprints hash the sync type, so a claim under another sync type is another entry and
    -- cannot fix the type of the honest one.
    UNIQUE (video_id, fingerprint, sync_type)
);
CREATE INDEX IF NOT EXISTS idx_provider_entries_stale ON provider_entries(id) WHERE score_gen <> score_done_gen;
CREATE INDEX IF NOT EXISTS idx_provider_entries_creator ON provider_entries(created_by, first_seen_at)
    WHERE created_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS provider_votes (
    id SERIAL PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES provider_entries(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    vote SMALLINT NOT NULL CHECK (vote IN (-1, 1)),
    -- The source key the voter saw serving the entry; it joins providers[] only while the vote counts.
    provider TEXT NOT NULL,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    first_cast_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    counts_at INTEGER,
    UNIQUE (entry_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_votes_user ON provider_votes(user_id);
CREATE INDEX IF NOT EXISTS idx_provider_votes_counts_at ON provider_votes(counts_at) WHERE counts_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_provider_votes_created ON provider_votes(created_at);

CREATE TABLE IF NOT EXISTS provider_reports (
    id SERIAL PRIMARY KEY,
    entry_id INTEGER NOT NULL REFERENCES provider_entries(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('wrong_song', 'bad_sync', 'other')),
    details TEXT,
    created_at INTEGER NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW())::INTEGER),
    UNIQUE (entry_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_provider_reports_user ON provider_reports(user_id);

-- One daily downvote budget covers lyric and provider votes. The partial unique indexes replace the
-- old (user_id, lyrics_id, direction) key; they are built before that key is dropped.
ALTER TABLE vote_budget_ledger ADD COLUMN IF NOT EXISTS entry_kind TEXT NOT NULL DEFAULT 'lyric';
ALTER TABLE vote_budget_ledger ADD COLUMN IF NOT EXISTS provider_entry_id INTEGER
    REFERENCES provider_entries(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_vote_budget_ledger_lyric
    ON vote_budget_ledger(user_id, lyrics_id, direction) WHERE entry_kind = 'lyric';
CREATE UNIQUE INDEX IF NOT EXISTS uq_vote_budget_ledger_provider
    ON vote_budget_ledger(user_id, provider_entry_id, direction) WHERE entry_kind = 'provider';
-- A provider row has no lyrics_id, so the old (user_id, lyrics_id, direction) key cannot hold it; the
-- ledger gets a surrogate key in its place. This runs once, guarded by the new column: the rewrite is
-- small because the ledger only keeps a day of counted votes plus held ones.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'vote_budget_ledger' AND column_name = 'id'
    ) THEN
        ALTER TABLE vote_budget_ledger DROP CONSTRAINT IF EXISTS vote_budget_ledger_pkey;
        ALTER TABLE vote_budget_ledger ADD COLUMN id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY;
    END IF;
END $$;
ALTER TABLE vote_budget_ledger ALTER COLUMN lyrics_id DROP NOT NULL;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vote_budget_ledger_entry_check') THEN
        ALTER TABLE vote_budget_ledger ADD CONSTRAINT vote_budget_ledger_entry_check CHECK (
            (entry_kind = 'lyric' AND lyrics_id IS NOT NULL AND provider_entry_id IS NULL)
            OR (entry_kind = 'provider' AND provider_entry_id IS NOT NULL AND lyrics_id IS NULL)
        );
    END IF;
END $$;
