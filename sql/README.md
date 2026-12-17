# SQL 演習ファイル

## 目的

- `000_check_connection.sql`: 接続先データベース・ユーザー、SQL 実行可否、DB サーバー時刻を読み取り専用で確認します。
- `010_setup_sample_products.sql`: 演習用 `products` テーブルとサンプルデータを準備し、登録内容を表示します。

## 実行方法と対象

Neon Console の SQL Editor で、以下の順序で手動実行します。

1. `000_check_connection.sql`
2. `010_setup_sample_products.sql`（接続先を確認し、既存テーブルの内容が教材と一致すると確認できた後）

対象は授業で接続確認に使用した Neon ブランチおよび PostgreSQL データベースです。Preview と Production が同一 DB を参照する教材設定を前提にします。

SQL ファイルを GitHub に保存しただけでは SQL は実行されず、Neon のデータベースにも変更は加わりません。

## 実行記録

| 順序 | SQL ファイル                    | 対象 Neon ブランチ / DB | 実行日時                             | 結果                                                                               |
| ---- | ------------------------------- | ----------------------- | ------------------------------------ | ---------------------------------------------------------------------------------- |
| 1    | `000_check_connection.sql`      | `production` / `neondb` | 2026-11-11（利用者報告。時刻未確認） | 接続確認 SQL 成功との報告                                                          |
| 2    | `010_setup_sample_products.sql` | `production` / `neondb` | 2026-11-11（利用者報告。時刻未確認） | テーブル作成済み、商品3件登録済みとの報告。ローカルアプリで教材の3商品・価格を確認 |

実行結果は利用者の Neon SQL Editor での報告に基づきます。AI は SQL Editor に直接接続して実行していません。

## TODO V1 テーブル

`todo/020_create_todo_tasks.sql` は `public.todo_tasks` を非破壊で作成し、列定義と既存行数を確認します。既存テーブルがある場合は自動で変更・削除しません。実行前に `production` / `neondb` を選択し、実行後の列定義が仕様と異なる場合は後続の実装に進まず報告してください。

| SQL ファイル                     | 対象 Neon ブランチ / DB | 実行日時                             | 結果                                                                                                   |
| -------------------------------- | ----------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `todo/020_create_todo_tasks.sql` | `production` / `neondb` | 2026-11-11（利用者報告、時刻未確認） | 実行成功。`id`, `title`, `is_completed`, `created_at`、主キー・CHECK 制約を確認。既存データ0件との報告 |

## TODO V2 テーブル

`todo/021_create_todo_tasks_v2.sql` は `public.v2_todo_tasks` のみを対象にし、V1 の `todo_tasks` は変更しません。`CREATE TABLE IF NOT EXISTS` の後に列定義と既存行を表示します。V1 データの移行・複製は行いません。

| SQL ファイル                        | 対象 Neon ブランチ / DB | 実行日時                             | 結果                                                                                                               |
| ----------------------------------- | ----------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `todo/021_create_todo_tasks_v2.sql` | `production` / `neondb` | 2026-11-11（利用者報告、時刻未確認） | 実行成功。5カラム、PRIMARY KEY、CHECK、priority DEFAULT normal を確認。初期データ0件。V1 `todo_tasks` の存在も確認 |

## AI 会話アプリ V2

`ai/040_create_ai_v2_tables.sql`はV2専用の`ai_v2_conversations`と`ai_v2_turns`だけを対象にします。AI V1やTODOテーブルは変更しません。使い捨てPostgreSQL 16では新規作成・再実行と、同名の不一致indexおよび`NOT VALID` CHECK制約で停止することを確認しています。これはNeon上での実行記録ではありません。

利用者から、ローカルの`/ai/v2/`で画面、会話作成、Gemini回答、過去の会話を踏まえた追加質問、会話間分離、再読み込み後の再開が成功し、Neonへの保存も確認したとの報告があります。対象はNeon Branch `production` / Database `neondb`で、DDL適用と定義照合も成功との報告です。以下の実行記録は利用者報告であり、CodexはNeonへ接続・再照合していません。

### Neon確認・適用手順（利用者実施）

1. Neon Consoleで正確なProject・branch・databaseを確認し、試験記録に対象名と確認日時を記録します。接続文字列や認証情報は資料へ記載しません。
2. `ai/040_create_ai_v2_tables.sql`冒頭の読み取り専用SELECTを個別に実行し、`information_schema.columns`、`pg_get_constraintdef`、`pg_index`、`pg_get_indexdef`、`pg_get_expr`等の結果を確認します。既存の同名テーブル・制約・indexが期待定義と不一致なら停止し、既存オブジェクトを削除・変更して合わせないでください。
3. 適用状態が確認できない場合は、同名オブジェクトのcatalog照合なしにDDL全体を再実行しないでください。差分レビューと承認後、必要な場合だけNeon SQL EditorでDDLを実行し、結果と対象を記録します。
4. 適用後、V2画面から会話とturnを作成し、Neon SQL Editorで読み取り専用SELECTを実行して、該当conversationのtitleとturnのprompt/responseが保存されていることを確認します。ブラウザを再読み込みし、同じ会話を選んで履歴が再表示されることも確認します。
5. ブラウザ開発者ツールのNetworkで、一覧GET `200`、会話作成POST `201`、turn履歴GET `200`、質問POST `201`を確認します。確認できないstatusは推測せず未確認と記録します。

### 実行記録

| 対象             | Neon branch / DB        | 実施者・確認日               | 結果                                                                                                                                                   |
| ---------------- | ----------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| V2 DDL・保存確認 | `production` / `neondb` | 利用者報告（実施日時未記録） | DDL適用・定義照合、Neon保存、会話間分離、再読み込み後再開成功。会話一覧GET 200、会話作成POST 201、履歴GET 200、質問POST 201。Codexによる独立再検証なし |

## リアルタイムチャット

- `chat/050_create_chat_tables.sql`: チャット履歴用 `public.chat_messages` と固定5席リース管理用 `public.chat_room_seats`（`lobby` の `slot_no` 1〜5）を非破壊で作成・照合します。既存の TOP / TODO / AI テーブルは変更しません。
- `chat/051_create_chat_adapter.sql`: `@socket.io/postgres-adapter` 0.5.0 用の補助テーブル `public.chat_socket_io_attachments` を非破壊で作成・照合します。

### Neon 確認・適用手順（手動実施）

1. Neon Console で検証用のブランチ・データベース名を確認し、接続文字列や認証情報を文書に残さず対象ラベルと日時だけを記録します。
2. `chat/050_create_chat_tables.sql` および `chat/051_create_chat_adapter.sql` の冒頭にある読み取り専用 SELECT を先に実行し、既存の同名テーブル・制約・インデックス・デフォルト値に不一致がないことを確認します。不一致があれば自動修復・削除せず停止します。
3. 差分レビューと明示的な承認後のみ、Neon SQL Editor で `050_create_chat_tables.sql` → `051_create_chat_adapter.sql` の順に手動実行します。
4. `@socket.io/postgres-adapter` は `LISTEN/NOTIFY` を使うため、Neon のトランザクションモード Pooled URL（`DATABASE_URL`）ではなく、セッション対応の Direct 接続 URL を専用環境変数 `CHAT_ADAPTER_DATABASE_URL` へ設定して検証します。

| SQL ファイル                       | 対象 Neon ブランチ / DB | 実行日時                                | 結果                                                                                                                                             |
| ---------------------------------- | ----------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chat/050_create_chat_tables.sql`  | 未報告（利用者環境）    | 2026-12-16 15:28 JST 報告（時刻未確認） | 使い捨て PostgreSQL 16 で検証済み。利用者から実 Neon での1投稿1行保存・5席制御の成功報告あり（ブランチ/DB名・DDL照合ログ未報告、独立再検証なし） |
| `chat/051_create_chat_adapter.sql` | 未報告（利用者環境）    | 2026-12-16 15:28 JST 報告（時刻未確認） | 使い捨て PostgreSQL 16 で検証済み。利用者から3000/3001ポート間双方向配信の成功報告あり（ブランチ/DB名・DDL照合ログ未報告、独立再検証なし）       |

## リアルタイムチャット V2

- `chat_v2/060_create_chat_v2_tables.sql`: V2 専用の5テーブル（`public.chat_v2_rooms`、`public.chat_v2_room_slots`（固定5スロット `1..5`）、`public.chat_v2_room_seats`、`public.chat_v2_messages`、`public.chat_v2_auth_attempts`）と制約・インデックスを非破壊で作成・厳格カタログ照合します。既存 V1（`chat_messages`, `chat_room_seats`）および TODO / AI テーブルには一切変更を加えません。
- Postgres Adapter 用補助テーブル `public.chat_socket_io_attachments` が未作成の環境では、先に `chat/051_create_chat_adapter.sql` を適用してください。

### Neon 確認・適用手順（利用者手動実施）

1. Neon Console で検証対象の Project・ブランチ・データベース名を確認し、接続文字列や認証情報を含めず対象ラベルと確認日時のみ記録します。
2. `chat_v2/060_create_chat_v2_tables.sql` 冒頭の4本の読み取り専用 `SELECT`（`information_schema.columns`、`pg_constraint`、`pg_index`、`pg_attrdef`）を先に個別実行し、既存の同名オブジェクトに不一致がないことを確認します。不一致がある場合は `ALTER`/`DROP` せず停止してください。
3. 差分レビューと承認後、Neon SQL Editor で `chat_v2/060_create_chat_v2_tables.sql` を1トランザクションとして実行します（途中で不一致を検知した場合は自動でロールバック停止します）。`chat_socket_io_attachments` 未作成の場合は `chat/051_create_chat_adapter.sql` も同様に事前確認のうえ実行します。
4. 適用後、以下の読み取り専用クエリで `chat_v2_room_slots` に `slot_no` 1〜5 が登録されていること、および V1 `chat_room_seats` が変更されていないことを確認します。

```sql
SELECT slot_no, room_id FROM public.chat_v2_room_slots ORDER BY slot_no ASC;
SELECT count(*) AS v1_seats FROM public.chat_room_seats;
```

### 運用 Runbook（手動ルーム終了・7日経過後の手動削除）

管理 API（`POST /api/chat/v2/admin/rooms/:roomId/end`）が使えない場合の緊急手動終了 SQL（対象 `room_id` を確認して単一トランザクションで実行）:

```sql
BEGIN;
UPDATE public.chat_v2_rooms
SET ended_at = COALESCE(ended_at, clock_timestamp()), end_reason = COALESCE(end_reason, 'manual_admin')
WHERE id = '<TARGET_ROOM_UUID>';
UPDATE public.chat_v2_room_slots SET room_id = NULL WHERE room_id = '<TARGET_ROOM_UUID>';
UPDATE public.chat_v2_room_seats
SET seat_id = NULL, username = NULL, rejoin_token_hash = NULL,
    previous_rejoin_token_hash = NULL, previous_token_expires_at = NULL,
    active_socket_id = NULL, claimed_at = NULL, socket_generation = socket_generation + 1
WHERE room_id = '<TARGET_ROOM_UUID>' AND seat_id IS NOT NULL;
COMMIT;
```

終了から7日経過したルーム（および `ON DELETE CASCADE` で紐づく席・投稿・試行制限行）の任意手動削除（先に `SELECT` で対象件数確認後）:

```sql
SELECT id, name, created_at, expires_at, ended_at
FROM public.chat_v2_rooms
WHERE COALESCE(ended_at, expires_at) < clock_timestamp() - interval '7 days';

-- 件数確認後のみ実行:
DELETE FROM public.chat_v2_rooms
WHERE COALESCE(ended_at, expires_at) < clock_timestamp() - interval '7 days';
```

### 実行記録

| SQL ファイル                            | 対象 Neon ブランチ / DB  | 実行日時 | 結果                                                                                                    |
| --------------------------------------- | ------------------------ | -------- | ------------------------------------------------------------------------------------------------------- |
| `chat_v2/060_create_chat_v2_tables.sql` | 未適用（実 Neon 未実施） | -        | 使い捨て Docker PostgreSQL 16 で新規適用・2回再適用・不一致ロールバック停止を検証済み。実 Neon は未適用 |
