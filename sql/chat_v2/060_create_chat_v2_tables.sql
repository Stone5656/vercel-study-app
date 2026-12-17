-- Realtime Chat V2 schema (rooms, fixed 5 room slots, 5 seats/room, messages, auth attempts).
-- Intentionally non-destructive: stops on any existing schema mismatch without ALTER/DROP.
-- Review catalog output before applying to any persistent database.
-- Does NOT modify Chat V1 tables (chat_messages, chat_room_seats) or TODO/AI tables.

BEGIN;

-- Preflight: inspect existing columns, constraints, indexes, and defaults.
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default,
  is_identity,
  identity_generation
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN (
    'chat_v2_rooms',
    'chat_v2_room_slots',
    'chat_v2_room_seats',
    'chat_v2_messages',
    'chat_v2_auth_attempts'
  )
ORDER BY table_name, ordinal_position;

SELECT
  table_class.relname AS table_name,
  constraint_data.conname,
  constraint_data.contype,
  pg_get_constraintdef(constraint_data.oid, true) AS definition
FROM pg_constraint AS constraint_data
JOIN pg_class AS table_class
  ON table_class.oid = constraint_data.conrelid
JOIN pg_namespace AS table_schema
  ON table_schema.oid = table_class.relnamespace
WHERE table_schema.nspname = 'public'
  AND table_class.relname IN (
    'chat_v2_rooms',
    'chat_v2_room_slots',
    'chat_v2_room_seats',
    'chat_v2_messages',
    'chat_v2_auth_attempts'
  )
ORDER BY table_class.relname, constraint_data.conname;

SELECT
  table_class.relname AS table_name,
  index_class.relname AS index_name,
  pg_get_indexdef(index_data.indexrelid) AS definition,
  index_data.indkey::text AS key_attribute_numbers,
  index_data.indoption::text AS key_options,
  index_data.indnkeyatts,
  index_data.indnatts,
  index_data.indisunique,
  index_data.indisvalid,
  index_data.indisready,
  pg_get_expr(index_data.indpred, index_data.indrelid, true) AS partial_predicate
FROM pg_index AS index_data
JOIN pg_class AS table_class
  ON table_class.oid = index_data.indrelid
JOIN pg_namespace AS table_schema
  ON table_schema.oid = table_class.relnamespace
JOIN pg_class AS index_class
  ON index_class.oid = index_data.indexrelid
WHERE table_schema.nspname = 'public'
  AND table_class.relname IN (
    'chat_v2_rooms',
    'chat_v2_room_slots',
    'chat_v2_room_seats',
    'chat_v2_messages',
    'chat_v2_auth_attempts'
  )
ORDER BY table_class.relname, index_class.relname;

SELECT
  table_class.relname AS table_name,
  column_class.attname AS column_name,
  pg_get_expr(default_data.adbin, default_data.adrelid, true) AS default_expression
FROM pg_attrdef AS default_data
JOIN pg_class AS table_class
  ON table_class.oid = default_data.adrelid
JOIN pg_namespace AS table_schema
  ON table_schema.oid = table_class.relnamespace
JOIN pg_attribute AS column_class
  ON column_class.attrelid = default_data.adrelid
 AND column_class.attnum = default_data.adnum
WHERE table_schema.nspname = 'public'
  AND table_class.relname IN (
    'chat_v2_rooms',
    'chat_v2_room_slots',
    'chat_v2_room_seats',
    'chat_v2_messages',
    'chat_v2_auth_attempts'
  )
ORDER BY table_class.relname, column_class.attname;

CREATE TABLE IF NOT EXISTS public.chat_v2_rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  duration_minutes SMALLINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  end_reason TEXT,
  CONSTRAINT chat_v2_rooms_name_length_check
    CHECK (char_length(name) >= 1 AND char_length(name) <= 40),
  CONSTRAINT chat_v2_rooms_name_not_blank_check
    CHECK (name ~ '[^[:space:]]'),
  CONSTRAINT chat_v2_rooms_name_trimmed_check
    CHECK (name = regexp_replace(name, '^[[:space:]]+|[[:space:]]+$', '', 'g')),
  CONSTRAINT chat_v2_rooms_password_hash_length_check
    CHECK (char_length(password_hash) >= 32),
  CONSTRAINT chat_v2_rooms_duration_minutes_check
    CHECK (duration_minutes >= 1 AND duration_minutes <= 60),
  CONSTRAINT chat_v2_rooms_expires_after_created_check
    CHECK (expires_at > created_at),
  CONSTRAINT chat_v2_rooms_end_reason_check
    CHECK (end_reason IS NULL OR end_reason IN ('manual_admin'))
);

CREATE TABLE IF NOT EXISTS public.chat_v2_room_slots (
  slot_no SMALLINT PRIMARY KEY,
  room_id UUID UNIQUE REFERENCES public.chat_v2_rooms(id) ON DELETE SET NULL,
  CONSTRAINT chat_v2_room_slots_slot_no_check
    CHECK (slot_no >= 1 AND slot_no <= 5)
);

CREATE TABLE IF NOT EXISTS public.chat_v2_room_seats (
  room_id UUID NOT NULL REFERENCES public.chat_v2_rooms(id) ON DELETE CASCADE,
  seat_no SMALLINT NOT NULL,
  seat_id UUID,
  username TEXT,
  rejoin_token_hash TEXT,
  previous_rejoin_token_hash TEXT,
  previous_token_expires_at TIMESTAMPTZ,
  active_socket_id TEXT,
  socket_generation BIGINT NOT NULL DEFAULT 0,
  claimed_at TIMESTAMPTZ,
  last_connected_at TIMESTAMPTZ,
  last_disconnected_at TIMESTAMPTZ,
  PRIMARY KEY (room_id, seat_no),
  CONSTRAINT chat_v2_room_seats_seat_no_check
    CHECK (seat_no >= 1 AND seat_no <= 5),
  CONSTRAINT chat_v2_room_seats_username_check
    CHECK (
      username IS NULL
      OR (
        char_length(username) >= 1
        AND char_length(username) <= 30
        AND username ~ '[^[:space:]]'
        AND username = regexp_replace(username, '^[[:space:]]+|[[:space:]]+$', '', 'g')
      )
    ),
  CONSTRAINT chat_v2_room_seats_socket_generation_check
    CHECK (socket_generation >= 0),
  CONSTRAINT chat_v2_room_seats_consistency_check
    CHECK (
      (
        seat_id IS NULL
        AND username IS NULL
        AND rejoin_token_hash IS NULL
        AND previous_rejoin_token_hash IS NULL
        AND previous_token_expires_at IS NULL
        AND active_socket_id IS NULL
        AND claimed_at IS NULL
      )
      OR
      (
        seat_id IS NOT NULL
        AND username IS NOT NULL
        AND rejoin_token_hash IS NOT NULL
        AND claimed_at IS NOT NULL
        AND (
          (previous_rejoin_token_hash IS NULL AND previous_token_expires_at IS NULL)
          OR
          (previous_rejoin_token_hash IS NOT NULL AND previous_token_expires_at IS NOT NULL)
        )
      )
    )
);

CREATE TABLE IF NOT EXISTS public.chat_v2_messages (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id UUID NOT NULL REFERENCES public.chat_v2_rooms(id) ON DELETE CASCADE,
  seat_id UUID NOT NULL,
  username TEXT NOT NULL,
  comment TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chat_v2_messages_username_length_check
    CHECK (char_length(username) >= 1 AND char_length(username) <= 30),
  CONSTRAINT chat_v2_messages_username_not_blank_check
    CHECK (username ~ '[^[:space:]]'),
  CONSTRAINT chat_v2_messages_username_trimmed_check
    CHECK (username = regexp_replace(username, '^[[:space:]]+|[[:space:]]+$', '', 'g')),
  CONSTRAINT chat_v2_messages_comment_length_check
    CHECK (char_length(comment) >= 1 AND char_length(comment) <= 2000),
  CONSTRAINT chat_v2_messages_comment_not_blank_check
    CHECK (comment ~ '[^[:space:]]'),
  CONSTRAINT chat_v2_messages_comment_trimmed_check
    CHECK (comment = regexp_replace(comment, '^[[:space:]]+|[[:space:]]+$', '', 'g'))
);

CREATE TABLE IF NOT EXISTS public.chat_v2_auth_attempts (
  room_id UUID NOT NULL REFERENCES public.chat_v2_rooms(id) ON DELETE CASCADE,
  client_key_hash TEXT NOT NULL,
  failed_count SMALLINT NOT NULL DEFAULT 0,
  window_started_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  locked_until TIMESTAMPTZ,
  PRIMARY KEY (room_id, client_key_hash),
  CONSTRAINT chat_v2_auth_attempts_failed_count_check
    CHECK (failed_count >= 0)
);

-- Verify exact columns, defaults, and constraints before seeding rows or creating indexes.
DO $$
BEGIN
  -- 1. Column verification for all 5 tables
  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
  ) <> 8 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'id' AND data_type = 'uuid' AND is_nullable = 'NO'
      AND column_default = 'gen_random_uuid()'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'name' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'password_hash' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'duration_minutes' AND data_type = 'smallint' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'created_at' AND data_type = 'timestamp with time zone'
      AND is_nullable = 'NO' AND column_default = 'CURRENT_TIMESTAMP'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'expires_at' AND data_type = 'timestamp with time zone'
      AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'ended_at' AND data_type = 'timestamp with time zone'
      AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_rooms'
      AND column_name = 'end_reason' AND data_type = 'text' AND is_nullable = 'YES'
  ) OR (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_slots'
  ) <> 2 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_slots'
      AND column_name = 'slot_no' AND data_type = 'smallint' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_slots'
      AND column_name = 'room_id' AND data_type = 'uuid' AND is_nullable = 'YES'
  ) OR (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
  ) <> 12 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'room_id' AND data_type = 'uuid' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'seat_no' AND data_type = 'smallint' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'seat_id' AND data_type = 'uuid' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'username' AND data_type = 'text' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'rejoin_token_hash' AND data_type = 'text' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'previous_rejoin_token_hash' AND data_type = 'text' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'previous_token_expires_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'active_socket_id' AND data_type = 'text' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'socket_generation' AND data_type = 'bigint' AND is_nullable = 'NO'
      AND column_default = '0'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'claimed_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'last_connected_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_room_seats'
      AND column_name = 'last_disconnected_at' AND data_type = 'timestamp with time zone' AND is_nullable = 'YES'
  ) OR (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_messages'
  ) <> 6 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_messages'
      AND column_name = 'id' AND data_type = 'bigint' AND is_nullable = 'NO'
      AND is_identity = 'YES' AND identity_generation = 'ALWAYS'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_messages'
      AND column_name = 'room_id' AND data_type = 'uuid' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_messages'
      AND column_name = 'seat_id' AND data_type = 'uuid' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_messages'
      AND column_name = 'username' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_messages'
      AND column_name = 'comment' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_messages'
      AND column_name = 'created_at' AND data_type = 'timestamp with time zone'
      AND is_nullable = 'NO' AND column_default = 'CURRENT_TIMESTAMP'
  ) OR (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_auth_attempts'
  ) <> 5 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_auth_attempts'
      AND column_name = 'room_id' AND data_type = 'uuid' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_auth_attempts'
      AND column_name = 'client_key_hash' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_auth_attempts'
      AND column_name = 'failed_count' AND data_type = 'smallint' AND is_nullable = 'NO'
      AND column_default = '0'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_auth_attempts'
      AND column_name = 'window_started_at' AND data_type = 'timestamp with time zone'
      AND is_nullable = 'NO' AND column_default = 'CURRENT_TIMESTAMP'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_v2_auth_attempts'
      AND column_name = 'locked_until' AND data_type = 'timestamp with time zone'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'Chat V2 column definition does not match the expected schema';
  END IF;

  -- 2. Primary keys, unique, foreign keys, and CHECK constraints
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.contype = 'p' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred
      AND ARRAY(
        SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['id']::text[]
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.conname = 'chat_v2_rooms_name_length_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkchar_lengthname>=1andchar_lengthname<=40'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.conname = 'chat_v2_rooms_name_not_blank_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkname~''[^[:space:]]'''
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.conname = 'chat_v2_rooms_name_trimmed_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkname=regexp_replacename,''^[[:space:]]+|[[:space:]]+$'','''',''g'''
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.conname = 'chat_v2_rooms_password_hash_length_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkchar_lengthpassword_hash>=32'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.conname = 'chat_v2_rooms_duration_minutes_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkduration_minutes>=1andduration_minutes<=60'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.conname = 'chat_v2_rooms_expires_after_created_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkexpires_at>created_at'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND c.conname = 'chat_v2_rooms_end_reason_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        IN (
          'checkend_reasonisnullorend_reason=''manual_admin''',
          'checkend_reasonisnullorend_reason=anyarray[''manual_admin'']'
        )
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_slots'
      AND c.contype = 'p' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred
      AND ARRAY(
        SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['slot_no']::text[]
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_slots'
      AND c.contype = 'u' AND c.convalidated
      AND ARRAY(
        SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['room_id']::text[]
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS ref ON ref.oid = c.confrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_slots'
      AND c.contype = 'f' AND c.convalidated AND ref.relname = 'chat_v2_rooms'
      AND c.confdeltype = 'n'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_slots'
      AND c.conname = 'chat_v2_room_slots_slot_no_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkslot_no>=1andslot_no<=5'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND c.contype = 'p' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred
      AND ARRAY(
        SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['room_id', 'seat_no']::text[]
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS ref ON ref.oid = c.confrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND c.contype = 'f' AND c.convalidated AND ref.relname = 'chat_v2_rooms'
      AND c.confdeltype = 'c'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND c.conname = 'chat_v2_room_seats_seat_no_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkseat_no>=1andseat_no<=5'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND c.conname = 'chat_v2_room_seats_username_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkusernameisnullorchar_lengthusername>=1andchar_lengthusername<=30andusername~''[^[:space:]]''andusername=regexp_replaceusername,''^[[:space:]]+|[[:space:]]+$'','''',''g'''
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND c.conname = 'chat_v2_room_seats_socket_generation_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checksocket_generation>=0'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND c.conname = 'chat_v2_room_seats_consistency_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkseat_idisnullandusernameisnullandrejoin_token_hashisnullandprevious_rejoin_token_hashisnullandprevious_token_expires_atisnullandactive_socket_idisnullandclaimed_atisnullorseat_idisnotnullandusernameisnotnullandrejoin_token_hashisnotnullandclaimed_atisnotnullandprevious_rejoin_token_hashisnullandprevious_token_expires_atisnullorprevious_rejoin_token_hashisnotnullandprevious_token_expires_atisnotnull'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.contype = 'p' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred
      AND ARRAY(
        SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['id']::text[]
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS ref ON ref.oid = c.confrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.contype = 'f' AND c.convalidated AND ref.relname = 'chat_v2_rooms'
      AND c.confdeltype = 'c'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.conname = 'chat_v2_messages_username_length_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkchar_lengthusername>=1andchar_lengthusername<=30'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.conname = 'chat_v2_messages_username_not_blank_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkusername~''[^[:space:]]'''
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.conname = 'chat_v2_messages_username_trimmed_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkusername=regexp_replaceusername,''^[[:space:]]+|[[:space:]]+$'','''',''g'''
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.conname = 'chat_v2_messages_comment_length_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkchar_lengthcomment>=1andchar_lengthcomment<=2000'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.conname = 'chat_v2_messages_comment_not_blank_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkcomment~''[^[:space:]]'''
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND c.conname = 'chat_v2_messages_comment_trimmed_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkcomment=regexp_replacecomment,''^[[:space:]]+|[[:space:]]+$'','''',''g'''
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_auth_attempts'
      AND c.contype = 'p' AND c.convalidated AND NOT c.condeferrable AND NOT c.condeferred
      AND ARRAY(
        SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['room_id', 'client_key_hash']::text[]
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS ref ON ref.oid = c.confrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_auth_attempts'
      AND c.contype = 'f' AND c.convalidated AND ref.relname = 'chat_v2_rooms'
      AND c.confdeltype = 'c'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_auth_attempts'
      AND c.conname = 'chat_v2_auth_attempts_failed_count_check'
      AND c.contype = 'c' AND c.convalidated AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkfailed_count>=0'
  ) THEN
    RAISE EXCEPTION 'Chat V2 constraint definition does not match the expected schema';
  END IF;
END
$$;

-- Seed the exact five fixed room slots (1..5).
INSERT INTO public.chat_v2_room_slots (slot_no)
VALUES (1), (2), (3), (4), (5)
ON CONFLICT (slot_no) DO NOTHING;

DO $$
BEGIN
  IF (SELECT count(*) FROM public.chat_v2_room_slots) <> 5
     OR (SELECT count(*) FROM public.chat_v2_room_slots WHERE slot_no BETWEEN 1 AND 5) <> 5 THEN
    RAISE EXCEPTION 'Chat V2 room slots table must contain exactly five fixed slots (1..5)';
  END IF;
END
$$;

-- Indexes
CREATE INDEX IF NOT EXISTS chat_v2_rooms_active_expires_idx
  ON public.chat_v2_rooms (expires_at ASC)
  WHERE ended_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS chat_v2_room_seats_token_uidx
  ON public.chat_v2_room_seats (rejoin_token_hash)
  WHERE rejoin_token_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS chat_v2_room_seats_prev_token_uidx
  ON public.chat_v2_room_seats (previous_rejoin_token_hash)
  WHERE previous_rejoin_token_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS chat_v2_room_seats_socket_uidx
  ON public.chat_v2_room_seats (active_socket_id)
  WHERE active_socket_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS chat_v2_messages_room_created_at_id_idx
  ON public.chat_v2_messages (room_id ASC, created_at DESC, id DESC);

-- Verify exact index definitions (IF NOT EXISTS skips existing same-name indexes).
DO $$
DECLARE
  rooms_expires_key TEXT;
  seat_token_key TEXT;
  seat_prev_token_key TEXT;
  seat_socket_key TEXT;
  message_keys TEXT;
BEGIN
  SELECT a.attnum::text INTO rooms_expires_key
  FROM pg_class AS t
  JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
  JOIN pg_attribute AS a ON a.attrelid = t.oid AND a.attname = 'expires_at'
  WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms';

  SELECT a.attnum::text INTO seat_token_key
  FROM pg_class AS t
  JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
  JOIN pg_attribute AS a ON a.attrelid = t.oid AND a.attname = 'rejoin_token_hash'
  WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats';

  SELECT a.attnum::text INTO seat_prev_token_key
  FROM pg_class AS t
  JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
  JOIN pg_attribute AS a ON a.attrelid = t.oid AND a.attname = 'previous_rejoin_token_hash'
  WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats';

  SELECT a.attnum::text INTO seat_socket_key
  FROM pg_class AS t
  JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
  JOIN pg_attribute AS a ON a.attrelid = t.oid AND a.attname = 'active_socket_id'
  WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats';

  SELECT format('%s %s %s', room_col.attnum, created_col.attnum, id_col.attnum)
  INTO message_keys
  FROM pg_class AS t
  JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
  JOIN pg_attribute AS room_col ON room_col.attrelid = t.oid AND room_col.attname = 'room_id'
  JOIN pg_attribute AS created_col ON created_col.attrelid = t.oid AND created_col.attname = 'created_at'
  JOIN pg_attribute AS id_col ON id_col.attrelid = t.oid AND id_col.attname = 'id'
  WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages';

  IF NOT EXISTS (
    SELECT 1 FROM pg_index AS idx
    JOIN pg_class AS t ON t.oid = idx.indrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS idx_class ON idx_class.oid = idx.indexrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_rooms'
      AND idx_class.relname = 'chat_v2_rooms_active_expires_idx'
      AND idx.indkey::text = rooms_expires_key
      AND idx.indoption::text = '0'
      AND idx.indnkeyatts = 1 AND idx.indnatts = 1
      AND NOT idx.indisunique AND idx.indisvalid AND idx.indisready
      AND idx.indpred IS NOT NULL
      AND regexp_replace(lower(pg_get_expr(idx.indpred, idx.indrelid, true)), '[[:space:]()]', '', 'g')
        = 'ended_atisnull'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_index AS idx
    JOIN pg_class AS t ON t.oid = idx.indrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS idx_class ON idx_class.oid = idx.indexrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND idx_class.relname = 'chat_v2_room_seats_token_uidx'
      AND idx.indkey::text = seat_token_key
      AND idx.indoption::text = '0'
      AND idx.indnkeyatts = 1 AND idx.indnatts = 1
      AND idx.indisunique AND idx.indisvalid AND idx.indisready
      AND idx.indpred IS NOT NULL
      AND regexp_replace(lower(pg_get_expr(idx.indpred, idx.indrelid, true)), '[[:space:]()]', '', 'g')
        = 'rejoin_token_hashisnotnull'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_index AS idx
    JOIN pg_class AS t ON t.oid = idx.indrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS idx_class ON idx_class.oid = idx.indexrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND idx_class.relname = 'chat_v2_room_seats_prev_token_uidx'
      AND idx.indkey::text = seat_prev_token_key
      AND idx.indoption::text = '0'
      AND idx.indnkeyatts = 1 AND idx.indnatts = 1
      AND idx.indisunique AND idx.indisvalid AND idx.indisready
      AND idx.indpred IS NOT NULL
      AND regexp_replace(lower(pg_get_expr(idx.indpred, idx.indrelid, true)), '[[:space:]()]', '', 'g')
        = 'previous_rejoin_token_hashisnotnull'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_index AS idx
    JOIN pg_class AS t ON t.oid = idx.indrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS idx_class ON idx_class.oid = idx.indexrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_room_seats'
      AND idx_class.relname = 'chat_v2_room_seats_socket_uidx'
      AND idx.indkey::text = seat_socket_key
      AND idx.indoption::text = '0'
      AND idx.indnkeyatts = 1 AND idx.indnatts = 1
      AND idx.indisunique AND idx.indisvalid AND idx.indisready
      AND idx.indpred IS NOT NULL
      AND regexp_replace(lower(pg_get_expr(idx.indpred, idx.indrelid, true)), '[[:space:]()]', '', 'g')
        = 'active_socket_idisnotnull'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_index AS idx
    JOIN pg_class AS t ON t.oid = idx.indrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS idx_class ON idx_class.oid = idx.indexrelid
    WHERE ns.nspname = 'public' AND t.relname = 'chat_v2_messages'
      AND idx_class.relname = 'chat_v2_messages_room_created_at_id_idx'
      AND idx.indkey::text = message_keys
      AND idx.indoption::text = '0 3 3'
      AND idx.indnkeyatts = 3 AND idx.indnatts = 3
      AND NOT idx.indisunique AND idx.indisvalid AND idx.indisready
      AND idx.indpred IS NULL
      AND regexp_replace(lower(pg_get_indexdef(idx.indexrelid)), '[[:space:]]', '', 'g')
        = 'createindexchat_v2_messages_room_created_at_id_idxonpublic.chat_v2_messagesusingbtree(room_id,created_atdesc,iddesc)'
  ) THEN
    RAISE EXCEPTION 'Chat V2 index definition does not match the expected schema';
  END IF;
END
$$;

COMMIT;
