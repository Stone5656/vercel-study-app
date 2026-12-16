-- Realtime Chat schema (messages + fixed 5-seat room lease table).
-- Intentionally non-destructive: stops on any existing schema mismatch without ALTER/DROP.
-- Review catalog output before applying to any persistent database.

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
  AND table_name IN ('chat_messages', 'chat_room_seats')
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
  AND table_class.relname IN ('chat_messages', 'chat_room_seats')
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
  AND table_class.relname IN ('chat_messages', 'chat_room_seats')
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
  AND table_class.relname IN ('chat_messages', 'chat_room_seats')
ORDER BY table_class.relname, column_class.attname;

CREATE TABLE IF NOT EXISTS public.chat_messages (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id TEXT NOT NULL,
  username TEXT NOT NULL,
  comment TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chat_messages_room_id_check
    CHECK (room_id = 'lobby'),
  CONSTRAINT chat_messages_username_length_check
    CHECK (char_length(username) >= 1 AND char_length(username) <= 30),
  CONSTRAINT chat_messages_username_not_blank_check
    CHECK (username ~ '[^[:space:]]'),
  CONSTRAINT chat_messages_username_trimmed_check
    CHECK (username = regexp_replace(username, '^[[:space:]]+|[[:space:]]+$', '', 'g')),
  CONSTRAINT chat_messages_comment_length_check
    CHECK (char_length(comment) >= 1 AND char_length(comment) <= 2000),
  CONSTRAINT chat_messages_comment_not_blank_check
    CHECK (comment ~ '[^[:space:]]'),
  CONSTRAINT chat_messages_comment_trimmed_check
    CHECK (comment = regexp_replace(comment, '^[[:space:]]+|[[:space:]]+$', '', 'g'))
);

CREATE TABLE IF NOT EXISTS public.chat_room_seats (
  room_id TEXT NOT NULL,
  slot_no SMALLINT NOT NULL,
  connection_id UUID,
  socket_id TEXT,
  lease_token UUID,
  expires_at TIMESTAMPTZ,
  PRIMARY KEY (room_id, slot_no),
  CONSTRAINT chat_room_seats_room_id_check
    CHECK (room_id = 'lobby'),
  CONSTRAINT chat_room_seats_slot_no_check
    CHECK (slot_no >= 1 AND slot_no <= 5),
  CONSTRAINT chat_room_seats_lease_consistency_check
    CHECK (
      (connection_id IS NULL AND socket_id IS NULL AND lease_token IS NULL AND expires_at IS NULL)
      OR
      (connection_id IS NOT NULL AND socket_id IS NOT NULL AND lease_token IS NOT NULL AND expires_at IS NOT NULL)
    )
);

-- Verify exact columns and constraints before seeding rows or creating indexes.
DO $$
BEGIN
  IF (
    SELECT count(*)
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_messages'
  ) <> 5 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
      AND column_name = 'id' AND data_type = 'bigint'
      AND is_nullable = 'NO' AND is_identity = 'YES'
      AND identity_generation = 'ALWAYS'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
      AND column_name = 'room_id' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
      AND column_name = 'username' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
      AND column_name = 'comment' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_messages'
      AND column_name = 'created_at'
      AND data_type = 'timestamp with time zone' AND is_nullable = 'NO'
      AND column_default = 'CURRENT_TIMESTAMP'
  ) OR (
    SELECT count(*)
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_room_seats'
  ) <> 6 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_room_seats'
      AND column_name = 'room_id' AND data_type = 'text' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_room_seats'
      AND column_name = 'slot_no' AND data_type = 'smallint' AND is_nullable = 'NO'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_room_seats'
      AND column_name = 'connection_id' AND data_type = 'uuid' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_room_seats'
      AND column_name = 'socket_id' AND data_type = 'text' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_room_seats'
      AND column_name = 'lease_token' AND data_type = 'uuid' AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'chat_room_seats'
      AND column_name = 'expires_at'
      AND data_type = 'timestamp with time zone' AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'Chat column definition does not match the expected schema';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.contype = 'p'
      AND c.convalidated
      AND NOT c.condeferrable
      AND NOT c.condeferred
      AND ARRAY(
        SELECT a.attname::text
        FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a
          ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['id']::text[]
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.conname = 'chat_messages_room_id_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkroom_id=''lobby'''
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.conname = 'chat_messages_username_length_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkchar_lengthusername>=1andchar_lengthusername<=30'
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.conname = 'chat_messages_username_not_blank_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkusername~''[^[:space:]]'''
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.conname = 'chat_messages_username_trimmed_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkusername=regexp_replaceusername,''^[[:space:]]+|[[:space:]]+$'','''',''g'''
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.conname = 'chat_messages_comment_length_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkchar_lengthcomment>=1andchar_lengthcomment<=2000'
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.conname = 'chat_messages_comment_not_blank_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkcomment~''[^[:space:]]'''
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND c.conname = 'chat_messages_comment_trimmed_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkcomment=regexp_replacecomment,''^[[:space:]]+|[[:space:]]+$'','''',''g'''
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_room_seats'
      AND c.contype = 'p'
      AND c.convalidated
      AND NOT c.condeferrable
      AND NOT c.condeferred
      AND ARRAY(
        SELECT a.attname::text
        FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a
          ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['room_id', 'slot_no']::text[]
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_room_seats'
      AND c.conname = 'chat_room_seats_room_id_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkroom_id=''lobby'''
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_room_seats'
      AND c.conname = 'chat_room_seats_slot_no_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkslot_no>=1andslot_no<=5'
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_room_seats'
      AND c.conname = 'chat_room_seats_lease_consistency_check'
      AND c.contype = 'c'
      AND c.convalidated
      AND NOT c.connoinherit
      AND regexp_replace(lower(pg_get_constraintdef(c.oid, true)), '[[:space:]()]|::text', '', 'g')
        = 'checkconnection_idisnullandsocket_idisnullandlease_tokenisnullandexpires_atisnullorconnection_idisnotnullandsocket_idisnotnullandlease_tokenisnotnullandexpires_atisnotnull'
  ) THEN
    RAISE EXCEPTION 'Chat constraint definition does not match the expected schema';
  END IF;
END
$$;

-- Seed the exact five fixed seats for the lobby room.
INSERT INTO public.chat_room_seats (room_id, slot_no)
VALUES
  ('lobby', 1),
  ('lobby', 2),
  ('lobby', 3),
  ('lobby', 4),
  ('lobby', 5)
ON CONFLICT (room_id, slot_no) DO NOTHING;

DO $$
BEGIN
  IF (SELECT count(*) FROM public.chat_room_seats) <> 5
     OR (SELECT count(*) FROM public.chat_room_seats WHERE room_id = 'lobby' AND slot_no BETWEEN 1 AND 5) <> 5 THEN
    RAISE EXCEPTION 'Chat room seats table must contain exactly five fixed slots (1..5) for lobby';
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS chat_messages_room_created_at_id_idx
  ON public.chat_messages (room_id ASC, created_at DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS chat_room_seats_active_connection_uidx
  ON public.chat_room_seats (room_id, connection_id)
  WHERE connection_id IS NOT NULL;

-- Verify exact index definitions (IF NOT EXISTS skips existing same-name indexes).
DO $$
DECLARE
  message_keys TEXT;
  seat_conn_keys TEXT;
BEGIN
  SELECT format('%s %s %s', room_col.attnum, created_col.attnum, id_col.attnum)
  INTO message_keys
  FROM pg_class AS t
  JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
  JOIN pg_attribute AS room_col ON room_col.attrelid = t.oid AND room_col.attname = 'room_id'
  JOIN pg_attribute AS created_col ON created_col.attrelid = t.oid AND created_col.attname = 'created_at'
  JOIN pg_attribute AS id_col ON id_col.attrelid = t.oid AND id_col.attname = 'id'
  WHERE ns.nspname = 'public' AND t.relname = 'chat_messages';

  SELECT format('%s %s', room_col.attnum, conn_col.attnum)
  INTO seat_conn_keys
  FROM pg_class AS t
  JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
  JOIN pg_attribute AS room_col ON room_col.attrelid = t.oid AND room_col.attname = 'room_id'
  JOIN pg_attribute AS conn_col ON conn_col.attrelid = t.oid AND conn_col.attname = 'connection_id'
  WHERE ns.nspname = 'public' AND t.relname = 'chat_room_seats';

  IF NOT EXISTS (
    SELECT 1
    FROM pg_index AS idx
    JOIN pg_class AS t ON t.oid = idx.indrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS idx_class ON idx_class.oid = idx.indexrelid
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_messages'
      AND idx_class.relname = 'chat_messages_room_created_at_id_idx'
      AND idx.indkey::text = message_keys
      AND idx.indoption::text = '0 3 3'
      AND idx.indnkeyatts = 3
      AND idx.indnatts = 3
      AND NOT idx.indisunique
      AND idx.indisvalid
      AND idx.indisready
      AND idx.indpred IS NULL
      AND regexp_replace(lower(pg_get_indexdef(idx.indexrelid)), '[[:space:]]', '', 'g')
        = 'createindexchat_messages_room_created_at_id_idxonpublic.chat_messagesusingbtree(room_id,created_atdesc,iddesc)'
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_index AS idx
    JOIN pg_class AS t ON t.oid = idx.indrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    JOIN pg_class AS idx_class ON idx_class.oid = idx.indexrelid
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_room_seats'
      AND idx_class.relname = 'chat_room_seats_active_connection_uidx'
      AND idx.indkey::text = seat_conn_keys
      AND idx.indoption::text = '0 0'
      AND idx.indnkeyatts = 2
      AND idx.indnatts = 2
      AND idx.indisunique
      AND idx.indisvalid
      AND idx.indisready
      AND idx.indpred IS NOT NULL
      AND regexp_replace(lower(pg_get_expr(idx.indpred, idx.indrelid, true)), '[[:space:]()]', '', 'g')
        = 'connection_idisnotnull'
      AND regexp_replace(lower(pg_get_indexdef(idx.indexrelid)), '[[:space:]()]', '', 'g')
        = 'createuniqueindexchat_room_seats_active_connection_uidxonpublic.chat_room_seatsusingbtreeroom_id,connection_idwhereconnection_idisnotnull'
  ) THEN
    RAISE EXCEPTION 'Chat index definition does not match the expected schema';
  END IF;
END
$$;

COMMIT;
