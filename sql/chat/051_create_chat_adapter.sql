-- Socket.IO Postgres Adapter (@socket.io/postgres-adapter 0.5.0) auxiliary attachment table.
-- Used for payloads exceeding 8000 bytes or containing binary data.
-- Intentionally non-destructive: stops on any existing schema mismatch without ALTER/DROP.

BEGIN;

-- Preflight: inspect existing columns, constraints, indexes, and defaults.
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'chat_socket_io_attachments'
ORDER BY ordinal_position;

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
  AND table_class.relname = 'chat_socket_io_attachments'
ORDER BY constraint_data.conname;

SELECT
  table_class.relname AS table_name,
  index_class.relname AS index_name,
  pg_get_indexdef(index_data.indexrelid) AS definition,
  index_data.indisunique,
  index_data.indisvalid,
  index_data.indisready
FROM pg_index AS index_data
JOIN pg_class AS table_class
  ON table_class.oid = index_data.indrelid
JOIN pg_namespace AS table_schema
  ON table_schema.oid = table_class.relnamespace
JOIN pg_class AS index_class
  ON index_class.oid = index_data.indexrelid
WHERE table_schema.nspname = 'public'
  AND table_class.relname = 'chat_socket_io_attachments'
ORDER BY index_class.relname;

CREATE TABLE IF NOT EXISTS public.chat_socket_io_attachments (
  id BIGSERIAL UNIQUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  payload BYTEA
);

DO $$
BEGIN
  IF (
    SELECT count(*)
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_socket_io_attachments'
  ) <> 3 OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_socket_io_attachments'
      AND column_name = 'id'
      AND data_type = 'bigint'
      AND is_nullable = 'NO'
      AND column_default LIKE 'nextval(%'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_socket_io_attachments'
      AND column_name = 'created_at'
      AND data_type = 'timestamp with time zone'
      AND is_nullable = 'YES'
      AND lower(coalesce(column_default, '')) = 'now()'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'chat_socket_io_attachments'
      AND column_name = 'payload'
      AND data_type = 'bytea'
      AND is_nullable = 'YES'
  ) OR NOT EXISTS (
    SELECT 1
    FROM pg_constraint AS c
    JOIN pg_class AS t ON t.oid = c.conrelid
    JOIN pg_namespace AS ns ON ns.oid = t.relnamespace
    WHERE ns.nspname = 'public'
      AND t.relname = 'chat_socket_io_attachments'
      AND c.contype IN ('u', 'p')
      AND c.convalidated
      AND ARRAY(
        SELECT a.attname::text
        FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, pos)
        JOIN pg_attribute AS a
          ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ORDER BY k.pos
      ) = ARRAY['id']::text[]
  ) THEN
    RAISE EXCEPTION 'Chat adapter attachment table definition does not match the expected schema';
  END IF;
END
$$;

COMMIT;
