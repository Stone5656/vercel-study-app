# リアルタイムチャット V2 設計書

最終更新: 2026-12-16
対応要件書: [`01_requirements.md`](01_requirements.md)

## 1. 設計 ID 一覧（DES-CHAT-V2-001〜010）

| DES ID          | 設計要素                                                              | 対応 REQ ID             |
| --------------- | --------------------------------------------------------------------- | ----------------------- |
| DES-CHAT-V2-001 | アプリ統合・ファイル構成・責務分割・依存関係（§2）                    | 001, 017, 018           |
| DES-CHAT-V2-002 | HTTP API・Socket.IO `/chat-v2` イベント契約・検証（§3）               | 001〜003, 006, 010, 019 |
| DES-CHAT-V2-003 | PostgreSQL 専用スキーマ・非破壊 DDL・ロック順序（§4）                 | 004, 005, 008, 010, 022 |
| DES-CHAT-V2-004 | 最大5部屋の原子的管理と終了時刻判定（§5）                             | 004, 005                |
| DES-CHAT-V2-005 | パスワード認証・試行制限・永続5席・再入室トークン保護（§6）           | 006〜009, 012〜014      |
| DES-CHAT-V2-006 | 投稿トランザクション・ルーム分離配信・終了競合・履歴同期（§7）        | 010, 011, 014, 015      |
| DES-CHAT-V2-007 | 複数インスタンス Adapter 比較・選定と Vercel 配置・Preview 設計（§8） | 015, 016                |
| DES-CHAT-V2-008 | ブラウザ UI 状態管理・モジュール分割・重複排除・遅延遮断（§9）        | 001, 009, 011〜013, 018 |
| DES-CHAT-V2-009 | セキュリティ・fail-closed 公開制御・安全ログ・AI 非連携（§8, §11）    | 006, 016, 017, 019, 021 |
| DES-CHAT-V2-010 | 講師による手動ルーム終了・期限監視・運用安全設計（§6, §10）           | 005, 014, 020           |

## 2. アプリ統合・責務分割・依存関係（DES-CHAT-V2-001）

### 2.1 ディレクトリ・ファイル構成

既存 V1（`src/apps/chat/`、`views/chat/`、`public/chat/`、`sql/chat/`）には一切変更を加えず、V2 を独立ディレクトリとして追加する。`src/app.ts` には `createChatV2Router()` をマウントし、`src/httpServer.ts` には V2 専用 namespace `/chat-v2`（`io.of('/chat-v2')`）を接続する。

```text
src/
  app.ts                                # createChatV2Router() を既存ルートの後ろ・static の前にマウント
  httpServer.ts                         # 既存 HTTP + Socket.IO + Postgres Adapter を共有し attachChatV2Socket(io.of('/chat-v2')) を追加
  apps/chat_v2/
    chatV2Types.ts                      # DTO・イベント/ack 型・エラーコード・定数・DI インターフェース
    chatV2Middleware.ts                 # fail-closed V2 公開ゲート・16 KiB JSON パーサ・Origin/Admin 認可ガード
    chatV2Validator.ts                  # ルーム名・パスワード・維持時間(1-60整数)・ユーザー名・コメント・UUID・16 KiB 検証
    chatV2Crypto.ts                     # scrypt ハッシュ生成/照合・256-bit 再入室トークン生成・SHA-256 変換
    chatV2RoomModel.ts                  # chat_v2_room_slots / chat_v2_rooms / chat_v2_auth_attempts の固定 SQL・トランザクション
    chatV2SeatModel.ts                  # chat_v2_room_seats の原子的5席確保・ローテート再接続・切断/退出・一括解放
    chatV2MessageModel.ts               # chat_v2_messages の席/期限検証付き INSERT RETURNING・最新20件 SELECT
    chatV2RoomService.ts                # ルーム一覧・作成（最大5部屋）・講師手動終了＋終了配信オーケストレーション
    chatV2SessionService.ts             # パスワード照合・試行制限・入室・同席再接続・旧Socket強制失効・退出・移動
    chatV2MessageService.ts             # 投稿検証・DB保存・commit後ルーム限定配信・履歴同期
    chatV2Controller.ts                 # HTTP 境界（EJS 描画・ルーム一覧/作成・管理終了 API の入出力変換）
    chatV2Router.ts                     # Express Router（/chat/v2/, /api/chat/v2/*）
    chatV2Socket.ts                     # Socket.IO /chat-v2 namespace バインド・ソケット単位直列化・期限監視タイマー
views/chat_v2/
  index.ejs                             # ルーム一覧・作成フォーム・入室ダイアログ・チャット領域（<%= %> のみ）
public/chat_v2/
  chat-v2.css                           # V2 専用スタイル
  state.js                              # クライアント状態・roomViewToken・BIGINT ID 重複排除・sessionStorage 永続化
  api.js                                # GET/POST /api/chat/v2/rooms HTTP クライアント
  socketClient.js                       # /chat-v2 WebSocket 接続・再接続・10秒同期・旧ルーム遅延イベント遮断
  renderer.js                           # textContent のみの純粋 DOM 描画（innerHTML 禁止）
  main.js                               # 画面初期化・DOM イベントと state/api/socketClient/renderer の接続
sql/chat_v2/
  060_create_chat_v2_tables.sql         # V2 専用5テーブル・固定5ルームスロット・インデックス・事前カタログ照合
```

### 2.2 責務分割の理由と依存方向

V1 では単一ルーム（`lobby`）のみだったため `chatService.ts` / `chatModel.ts` / `public/chat/chat.js` の各1ファイルで収まっていたが、V2 では「ルームライフサイクル（最大5部屋・維持時間・手動終了）」「認証・永続席・再入室トークン」「ルーム別メッセージ配信」「タブ内ルーム移動と遅延遮断」の4関心が独立して変化するため、以下のように分割する。

- **Model 3分割（Room / Seat / Message）**: ロック対象と変更理由が異なる（5部屋スロット管理 vs ルーム内5席とトークン vs 追記専用メッセージ）。SQL とトランザクション境界を責務ごとに閉じて単体テストとロック順序監査を容易にする。
- **Service 3分割（Room / Session / Message）**: ルーム作成・管理終了（HTTP 起点）、入室・再接続・退出・認証試行制限（認証・状態遷移）、投稿・履歴同期（コミット後配信）の責務を分離し、相互循環依存を禁止する。
- **ブラウザ JS 5分割（ES Modules `type="module"`）**: ビルドツールを追加せず、`state.js`（純粋状態・マージ）と `renderer.js`（純粋 DOM）を `socketClient.js`（通信）および `api.js`（HTTP）から分離する。これにより、ルーム移動時の遅延イベント遮断と BIGINT 重複排除ロジックを DOM/Socket から独立してテストできる。

```mermaid
flowchart TD
  Router["chatV2Router / Controller"] --> RoomSvc["chatV2RoomService"]
  Socket["chatV2Socket (/chat-v2)"] --> SessionSvc["chatV2SessionService"]
  Socket --> MsgSvc["chatV2MessageService"]
  RoomSvc --> RoomModel["chatV2RoomModel"]
  RoomSvc --> SeatModel["chatV2SeatModel"]
  RoomSvc --> Crypto["chatV2Crypto"]
  RoomSvc --> Broadcaster["ChatV2Broadcaster (Postgres Adapter)"]
  SessionSvc --> RoomModel
  SessionSvc --> SeatModel
  SessionSvc --> MsgModel["chatV2MessageModel"]
  SessionSvc --> Crypto
  SessionSvc --> Broadcaster
  MsgSvc --> MsgModel
  MsgSvc --> Broadcaster
  RoomModel --> Pool["src/db.ts requirePool()"]
  SeatModel --> Pool
  MsgModel --> Pool
```

### 2.3 主要処理経路

1. **ルーム作成**: `POST /api/chat/v2/rooms` → `chatV2Middleware`（公開ゲート・16 KiB JSON・Origin検証）→ `chatV2Controller` → `chatV2Validator` → `chatV2RoomService`（`chatV2Crypto.hashPassword`）→ `chatV2RoomModel.createRoomWithinLimit()`（`chat_v2_room_slots` 5行ロック→期限切れ枠回収→`chat_v2_rooms` INSERT→`chat_v2_room_seats` 5行生成→COMMIT）→ `201 Created`（パスワード非返却・自動入室なし）。
2. **入室**: Socket `chat_v2:join` → `chatV2Socket`（ソケット単位直列化）→ `chatV2Validator` → `chatV2SessionService.joinRoom()` → 試行制限確認 → `chatV2Crypto.verifyPassword` → 既存参加ルームがあれば先に明示退出 → `chatV2SeatModel.claimSeatAndFetchHistory()`（ルーム行ロック＋5席ロック→期限再検証→空き席確保→256-bit トークンハッシュ保存→最新20件取得→COMMIT）→ ack（`rejoinToken` を初回1回返却）＋同ルーム有効席へ `chat_v2:room:status` 配信。
3. **投稿**: Socket `chat_v2:message:send` → `chatV2Socket` → `chatV2Validator` → `chatV2MessageService.sendMessage()` → Adapter 健全性事前確認 → `chatV2MessageModel.insertMessageWithValidation()`（ルーム開催中＋席ID＋`active_socket_id`＋`socket_generation` 検証→INSERT RETURNING→有効受信 `socket_id` スナップショット→COMMIT）→ commit 後 `Broadcaster.broadcastMessage()` → ack（`delivery: 'published' | 'unconfirmed'`）。
4. **退出**: Socket `chat_v2:leave` → `chatV2Socket`（進行中 join/rejoin 待機）→ `chatV2SessionService.leaveRoom()` → `chatV2SeatModel.releaseSeatExplicit()`（`seat_id`・`active_socket_id`・`socket_generation` 一致条件で1席解放→COMMIT）→ 同ルーム有効席へ `chat_v2:room:status` 配信 → クライアント `sessionStorage` 削除。

### 2.4 URL・ルーティング登録順と既存機能への影響

- `GET /chat/v2` および `GET /chat/v2/`: `createChatV2Router()` が EJS `views/chat_v2/index.ejs` を描画（V2 停止時は 503）。
- `GET /api/chat/v2/rooms`: 開催中ルーム一覧を返却（公開ゲート適用）。
- `POST /api/chat/v2/rooms`: ルーム作成（公開ゲート → `Content-Type: application/json` → V2 専用 16 KiB JSON パーサ → V2 専用 JSON エラーハンドラ）。
- `POST /api/chat/v2/admin/rooms/:roomId/end`: 講師手動終了（`CHAT_V2_ADMIN_TOKEN` 認可必須、未設定時は 503 で完全無効）。
- 静的資産: `express.static(public)` により `/chat_v2/main.js`, `/chat_v2/state.js`, `/chat_v2/api.js`, `/chat_v2/socketClient.js`, `/chat_v2/renderer.js`, `/chat_v2/chat-v2.css` を配信。
- `src/app.ts` では `createChatV2Router()` を**共通 `express.json()` より前**（`createAiV2Router()` / `createAiRouter()` と同位置）にマウントする。V2 の `POST /api/chat/v2/*` は V2 専用 16 KiB JSON パーサ（`chatV2JsonParser`）・`Content-Type` 検査・V2 専用 JSON エラーハンドラで完結して処理し、共通 `express.json()`（100 KiB）や TODO/AI のエラー契約へ干渉しない。
- `src/httpServer.ts` では共有 Postgres Adapter の初期化条件を `isV1Enabled() || isV2Enabled()` へ分離する。これにより **V1 停止・V2 有効** の構成でも Adapter が正常初期化され、V1・V2 双方停止（Production 等）時のみ未初期化（Direct 接続 0）となる。

## 3. HTTP API・Socket.IO イベント契約（DES-CHAT-V2-002）

### 3.1 HTTP API 契約

| Method / Path                               | 認可・前提                   | Request Body                          | 成功応答                                                                                    | 主なエラー応答（固定安全文）                                                                                |
| ------------------------------------------- | ---------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET /chat/v2`, `GET /chat/v2/`             | V2 公開ゲート                | なし                                  | `200` EJS HTML（停止時は `503` 停止案内 EJS）                                               | `503 DEMO_DISABLED`                                                                                         |
| `GET /api/chat/v2/rooms`                    | V2 公開ゲート                | なし                                  | `200 { ok: true, rooms: ChatV2RoomSummary[], maxRooms: 5 }`（開催中のみ・パスワード非含有） | `503 DEMO_DISABLED`, `503 DB_UNAVAILABLE`                                                                   |
| `POST /api/chat/v2/rooms`                   | V2 公開ゲート + JSON 16 KiB  | `{ name, password, durationMinutes }` | `201 { ok: true, room: ChatV2RoomSummary }`（自動入室なし・パスワード非含有）               | `400 INVALID_JSON`, `413 PAYLOAD_TOO_LARGE`, `415`, `422 VALIDATION_ERROR`, `409 ROOM_LIMIT_REACHED`, `503` |
| `POST /api/chat/v2/admin/rooms/:roomId/end` | `X-Chat-V2-Admin-Token` 必須 | `{}`（任意）                          | `200 { ok: true, roomId, endedAt }`                                                         | `503 ADMIN_DISABLED`, `401 UNAUTHORIZED`, `404 ROOM_NOT_FOUND`, `503 DB_UNAVAILABLE`                        |

`ChatV2RoomSummary = { id: string, name: string, durationMinutes: number, occupiedSeats: number, capacity: 5, createdAt: string, expiresAt: string }`（`password` / `passwordHash` を型レベルで含めない）。

### 3.2 Socket.IO `/chat-v2` イベント契約

接続は `io('/chat-v2', { transports: ['websocket'] })` のみ。全イベントで plain object・許可キー・型・UTF-8 JSON 16,384 bytes 上限を境界検証する。

| 方向 / イベント                     | Payload                                             | Ack / 挙動                                                                                                                                                                                                                               |
| ----------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client `chat_v2:join`               | `{ roomId, username, password }`                    | 成功: `{ ok: true, room, seatNo, seatId, rejoinToken, socketGeneration, messages }`。失敗: `INVALID_PASSWORD`, `RATE_LIMITED`, `ROOM_FULL`, `ROOM_ENDED`, `ROOM_NOT_FOUND`, `VALIDATION_ERROR`, `ADAPTER_UNAVAILABLE`, `DB_UNAVAILABLE`  |
| Client `chat_v2:rejoin`             | `{ roomId, rejoinToken }`                           | 成功: `{ ok: true, room, seatNo, seatId, rejoinToken: rotatedToken, socketGeneration, messages }`（同席再利用＋30秒1回猶予付きトークン更新＋旧Socket失効）。失敗: `ROOM_ENDED`, `INVALID_TOKEN`, `ADAPTER_UNAVAILABLE`, `DB_UNAVAILABLE` |
| Client `chat_v2:token:ack`          | `{ roomId, socketGeneration }`                      | クライアントが新 `rejoinToken` を `sessionStorage` へ保存完了したことを通知し、DB の `previous_rejoin_token_hash` を即座に消去する（冪等）                                                                                               |
| Client `chat_v2:message:send`       | `{ roomId, comment }`                               | commit 成功後 `{ ok: true, message: ChatV2Message, delivery: 'published' \| 'unconfirmed' }`。失敗: `NOT_JOINED`, `ROOM_ENDED`, `ROOM_MISMATCH`, `VALIDATION_ERROR`, `PAYLOAD_TOO_LARGE`, `ADAPTER_UNAVAILABLE`, `DB_UNAVAILABLE`        |
| Client `chat_v2:history:sync`       | `{ roomId }`                                        | 席・世代・ルーム開催中を DB 検証後に最新20件（昇順）と `occupiedSeats`・`expiresAt` を返却。失敗: `NOT_JOINED`, `ROOM_ENDED`                                                                                                             |
| Client `chat_v2:leave`              | `{ roomId }`                                        | 明示退出。該当1席を解放し `{ ok: true }`。同ルーム有効席へ `chat_v2:room:status` 通知                                                                                                                                                    |
| Server `chat_v2:message:new`        | `{ roomId, message: ChatV2Message }`                | DB トランザクションで確定した対象ルームの有効 `active_socket_id` 宛てのみ配信（送信者含む・別ルーム/切断中/期限切れ除外）                                                                                                                |
| Server `chat_v2:room:status`        | `{ roomId, occupiedSeats, capacity: 5, expiresAt }` | 席数変動時に対象ルームの有効接続へ配信                                                                                                                                                                                                   |
| Server `chat_v2:room:ended`         | `{ roomId, reason: 'expired' \| 'manual_admin' }`   | ルーム終了時に対象ルームの接続中ソケットへ通知し、サーバー側で退室・権限失効させる                                                                                                                                                       |
| Server `chat_v2:session:superseded` | `{ roomId, reason: 'RECONNECTED_ELSEWHERE' }`       | 同席トークンで別ソケットが再接続した際に旧ソケットへ通知し即座に権限失効・切断させる                                                                                                                                                     |
| Server `chat_v2:delivery:degraded`  | `{ roomId, reason: 'ADAPTER_UNAVAILABLE' }`         | Adapter 障害時にローカル接続へ通知し、履歴同期への切替を案内                                                                                                                                                                             |

`ChatV2Message = { id: string, roomId: string, username: string, comment: string, createdAt: string }`（`id` は正の10進 BIGINT 文字列）。

## 4. PostgreSQL 専用スキーマとロック設計（DES-CHAT-V2-003）

V1 の `chat_messages` / `chat_room_seats` は変更しない。V2 専用 DDL `sql/chat_v2/060_create_chat_v2_tables.sql` に以下5テーブルを定義し、V1 の `050` と同様に事前カタログ照合（`information_schema.columns`, `pg_constraint`, `pg_index`, `pg_attrdef`）で不一致時は `ALTER`/`DROP` せずロールバック停止する。

### 4.1 `public.chat_v2_rooms`

| 列名               | 型            | 制約                                                                       |
| ------------------ | ------------- | -------------------------------------------------------------------------- |
| `id`               | `UUID`        | `PRIMARY KEY DEFAULT gen_random_uuid()`                                    |
| `name`             | `TEXT`        | `NOT NULL`, `char_length(name) BETWEEN 1 AND 40`, not-blank, trimmed CHECK |
| `password_hash`    | `TEXT`        | `NOT NULL`, `char_length(password_hash) >= 32`                             |
| `duration_minutes` | `SMALLINT`    | `NOT NULL CHECK (duration_minutes >= 1 AND duration_minutes <= 60)`        |
| `created_at`       | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP`                                       |
| `expires_at`       | `TIMESTAMPTZ` | `NOT NULL CHECK (expires_at > created_at)`                                 |
| `ended_at`         | `TIMESTAMPTZ` | nullable（手動終了時のみ `clock_timestamp()` を設定）                      |
| `end_reason`       | `TEXT`        | nullable, `CHECK (end_reason IS NULL OR end_reason IN ('manual_admin'))`   |

- インデックス: `chat_v2_rooms_active_expires_idx ON (expires_at ASC) WHERE ended_at IS NULL`

### 4.2 `public.chat_v2_room_slots`（固定5部屋枠テーブル）

| 列名      | 型         | 制約                                                                         |
| --------- | ---------- | ---------------------------------------------------------------------------- |
| `slot_no` | `SMALLINT` | `PRIMARY KEY CHECK (slot_no >= 1 AND slot_no <= 5)`（DDL で1〜5を固定投入）  |
| `room_id` | `UUID`     | nullable, `UNIQUE`, `REFERENCES public.chat_v2_rooms(id) ON DELETE SET NULL` |

### 4.3 `public.chat_v2_room_seats`（各ルーム固定5席テーブル）

| 列名                         | 型            | 制約                                                                                               |
| ---------------------------- | ------------- | -------------------------------------------------------------------------------------------------- |
| `room_id`                    | `UUID`        | `NOT NULL REFERENCES public.chat_v2_rooms(id) ON DELETE CASCADE`                                   |
| `seat_no`                    | `SMALLINT`    | `NOT NULL CHECK (seat_no >= 1 AND seat_no <= 5)`                                                   |
| `seat_id`                    | `UUID`        | nullable（入室中に一意な論理席ID。退出/ルーム終了で `NULL`）                                       |
| `username`                   | `TEXT`        | nullable, `char_length(username) BETWEEN 1 AND 30`, not-blank, trimmed CHECK                       |
| `rejoin_token_hash`          | `TEXT`        | nullable（現行トークンの SHA-256 hex 64文字。部分一意インデックス）                                |
| `previous_rejoin_token_hash` | `TEXT`        | nullable（ack 消失復旧用の直前トークン SHA-256 hex。1回復旧・`token:ack`・次操作・30秒経過で消去） |
| `previous_token_expires_at`  | `TIMESTAMPTZ` | nullable（`previous_rejoin_token_hash` の猶予期限。最長30秒）                                      |
| `active_socket_id`           | `TEXT`        | nullable（現在接続中の Socket.IO ID。切断時は `NULL` にするが `seat_id` とトークンは保持）         |
| `socket_generation`          | `BIGINT`      | `NOT NULL DEFAULT 0`（入室・再接続・退出・終了のたびに単調増加するフェンシング世代番号）           |
| `claimed_at`                 | `TIMESTAMPTZ` | nullable                                                                                           |
| `last_connected_at`          | `TIMESTAMPTZ` | nullable                                                                                           |
| `last_disconnected_at`       | `TIMESTAMPTZ` | nullable                                                                                           |

- `PRIMARY KEY (room_id, seat_no)`
- 整合性 CHECK: `(seat_id IS NULL AND username IS NULL AND rejoin_token_hash IS NULL AND previous_rejoin_token_hash IS NULL AND previous_token_expires_at IS NULL AND active_socket_id IS NULL AND claimed_at IS NULL) OR (seat_id IS NOT NULL AND username IS NOT NULL AND rejoin_token_hash IS NOT NULL AND claimed_at IS NOT NULL AND ((previous_rejoin_token_hash IS NULL AND previous_token_expires_at IS NULL) OR (previous_rejoin_token_hash IS NOT NULL AND previous_token_expires_at IS NOT NULL)))`
- 部分一意インデックス: `chat_v2_room_seats_token_uidx ON (rejoin_token_hash) WHERE rejoin_token_hash IS NOT NULL`、`chat_v2_room_seats_prev_token_uidx ON (previous_rejoin_token_hash) WHERE previous_rejoin_token_hash IS NOT NULL`、`chat_v2_room_seats_socket_uidx ON (active_socket_id) WHERE active_socket_id IS NOT NULL`

### 4.4 `public.chat_v2_messages`

| 列名         | 型            | 制約                                                                            |
| ------------ | ------------- | ------------------------------------------------------------------------------- |
| `id`         | `BIGINT`      | `GENERATED ALWAYS AS IDENTITY PRIMARY KEY`                                      |
| `room_id`    | `UUID`        | `NOT NULL REFERENCES public.chat_v2_rooms(id) ON DELETE CASCADE`                |
| `seat_id`    | `UUID`        | `NOT NULL`                                                                      |
| `username`   | `TEXT`        | `NOT NULL`, `char_length(username) BETWEEN 1 AND 30`, not-blank, trimmed CHECK  |
| `comment`    | `TEXT`        | `NOT NULL`, `char_length(comment) BETWEEN 1 AND 2000`, not-blank, trimmed CHECK |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP`                                            |

- インデックス: `chat_v2_messages_room_created_at_id_idx ON (room_id ASC, created_at DESC, id DESC)`

### 4.5 `public.chat_v2_auth_attempts`（複数インスタンス共有パスワード試行制限）

| 列名                | 型            | 制約                                                             |
| ------------------- | ------------- | ---------------------------------------------------------------- |
| `room_id`           | `UUID`        | `NOT NULL REFERENCES public.chat_v2_rooms(id) ON DELETE CASCADE` |
| `client_key_hash`   | `TEXT`        | `NOT NULL`（接続元識別キーのハッシュ、生 IP 非保存）             |
| `failed_count`      | `SMALLINT`    | `NOT NULL DEFAULT 0 CHECK (failed_count >= 0)`                   |
| `window_started_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT CURRENT_TIMESTAMP`                             |
| `locked_until`      | `TIMESTAMPTZ` | nullable                                                         |

- `PRIMARY KEY (room_id, client_key_hash)`

### 4.6 デッドロック防止ロック順序

すべての複数行トランザクションは以下の固定階層・昇順で `FOR UPDATE` ロックを取得する。

1. `chat_v2_room_slots`（`ORDER BY slot_no ASC`）
2. `chat_v2_rooms`（対象 `id`）
3. `chat_v2_room_seats`（対象 `room_id`, `ORDER BY seat_no ASC`）

## 5. 最大5部屋の原子的管理と終了時刻判定（DES-CHAT-V2-004）

- **終了時刻の確定**: `INSERT INTO chat_v2_rooms ... VALUES (..., clock_timestamp(), clock_timestamp() + make_interval(mins => $dur))` により DB 時刻で確定し、以後すべての有効性判定は DB の `ended_at IS NULL AND expires_at > clock_timestamp()` で行う（アプリサーバー間の時刻ズレを排除）。
- **4部屋状態からの2件同時作成**: 両トランザクションが `chat_v2_room_slots ORDER BY slot_no ASC FOR UPDATE` を最初に取得するため直列化される。先着が期限切れ枠を `NULL` へ回収した上で残り1枠に新 `room_id` を書き込み `COMMIT`、後着は5枠すべてが開催中と判定し `ROLLBACK`（`409 ROOM_LIMIT_REACHED`）となる。
- **ルーム一覧取得**: `SELECT r.*, count(s.seat_id) ... FROM chat_v2_room_slots sl JOIN chat_v2_rooms r ON r.id = sl.room_id LEFT JOIN chat_v2_room_seats s ON s.room_id = r.id WHERE r.ended_at IS NULL AND r.expires_at > clock_timestamp() GROUP BY r.id ORDER BY r.created_at DESC` により、0人の開催中ルームも含めつつ、期限切れ・手動終了ルームは即座に一覧から除外される。

## 6. 永続5席・パスワード認証・再入室トークン・手動終了（DES-CHAT-V2-005 / 010）

### 6.1 Socket ID と永続入室資格の分離

- **永続資格**: `chat_v2_room_seats` の `(room_id, seat_no, seat_id, rejoin_token_hash)`。タブ切断・ブラウザオフライン・Vercel Function タイムアウト切断でも保持され、ルーム終了または明示退出（`chat_v2:leave`）まで解放されない。
- **一時接続状態**: `active_socket_id` と `socket_generation`。切断時は `WHERE active_socket_id = $socketId AND socket_generation = $gen` の条件付き UPDATE で `active_socket_id = NULL` にするのみ（遅延切断イベントが再接続済みの新ソケットを上書きできない）。

### 6.2 `scrypt` 非同期実行・`maxmem`・同時実行制限とパスワード試行制限

1. **`scrypt` 実行制御（`chatV2Crypto.ts`）**:
   - Node.js 標準の非同期 `crypto.scrypt` を使用し（`scryptSync` 禁止）、OWASP 推奨強度 `N = 131072 (2^17), r = 8, p = 1, keylen = 32`、16バイト乱数ソルト、`maxmem = 256 * 1024 * 1024`（256 MiB）を設定する。
   - プロセス内セマフォで同時実行数を最大 **2**、待機キュー上限を **8** に制限する。超過時は即座に `503 SERVICE_BUSY` を返し、並行攻撃によるイベントループ遅延やメモリ枯渇を防止する。
2. **パスワード試行制限（並行回避防止・偽装対策）**:
   - クライアントが任意に変更できるヘッダやペイロード値は使用せず、サーバー側ネットワーク接続元アドレス（`socket.handshake.address` を正規化しハッシュ化した `ip:<hash>`）と、ルーム全体の総当たり上限キー（`__room_global__`: 5分間に20回失敗でロック）の**二層**で `chat_v2_auth_attempts` を管理する。
   - `scrypt` 実行前に単一トランザクションで対象2行を `ORDER BY client_key_hash ASC FOR UPDATE` ロックし、5分窓リセット判定のうえ**試行回数を事前加算**する。上限（5回 / ルーム全体20回）を超過した場合は `locked_until = clock_timestamp() + interval '5 minutes'` を記録し `scrypt` を実行せず即座に `RATE_LIMITED` を返す。5回目の失敗時は検証後に `locked_until` を設定し、認証成功時は該当接続元の失敗回数を `0` にリセットする。これにより、同時多発の並行要求でも5回を超える検証通過を完全に防ぐ。

### 6.3 再入室トークンの ack 消失復旧・複製タブ対策・旧 Socket 権限失効

1. **生成と保管**: `crypto.randomBytes(32).toString('base64url')`（256-bit）を発行し、DB には `SHA-256` ダイジェストのみ保存する。ブラウザはタブ固有の `sessionStorage` に保持する。
2. **ack 消失復旧付きトークンローテーション**:
   - `chat_v2:rejoin` で現行 `rejoin_token_hash` に一致した場合、新トークン `T2` を発行して `rejoin_token_hash = sha256(T2)` とし、旧トークンハッシュを `previous_rejoin_token_hash` へ最長 **30秒** の猶予付きで退避する。
   - クライアントが `T2` を `sessionStorage` へ保存完了すると `chat_v2:token:ack({ roomId, socketGeneration })` を送信し、サーバーは即座に `previous_rejoin_token_hash = NULL` へ消去する（後続の `message:send` / `history:sync` 実行時にも自動消去）。
   - `T2` の ack が通信断で消失した場合、クライアントは保持中の `T1` で再試行する。サーバーは 30 秒以内であれば `previous_rejoin_token_hash` に1回限り一致を認め、新トークン `T3` を発行しつつ `previous_rejoin_token_hash = NULL` へ即消去し、`socket_generation` を `+1` する。これにより ack 消失からの確実な復旧と無制限リプレイ防止を両立する。
3. **複製タブ・同時再接続・旧 Socket 失効**:
   - タブ複製で `sessionStorage` がコピーされた場合でも、DB の `chat_v2_room_seats` 行ロック（`FOR UPDATE`）が全プロセス間の同時 `rejoin` を直列化する。
   - 後着/勝者ソケットは `socket_generation` を `+1` して `active_socket_id` を更新し、以前の `active_socket_id` に対して Postgres Adapter 経由で `chat_v2:session:superseded` を通知して強制切断する。
   - 旧ソケットが切断前に送った `message:send` / `history:sync` は DB 照合（`active_socket_id` と `socket_generation` 一致）で即座に `NOT_JOINED` 拒否される。
   - クライアントは `chat_v2:session:superseded` 受信時に `sessionStorage` をクリアし自動再接続を停止することで、複製タブ間の無限再接続ピンポンを防止する。
4. **1タブ1ルーム制約**: 同一ソケットまたは同一タブが別ルームへ入室する場合、クライアントは旧ルームへ `chat_v2:leave` 送信後に新ルームへ `chat_v2:join` し、サーバー側でも同一 `socket.id` が既に他ルームの `active_socket_id` を持つ場合は先に旧席を解放してから新席を確保する。

### 6.3 期限切れ・手動終了時の強制遮断

- **サーバー側全経路遮断**: `join` / `rejoin` / `message:send` / `history:sync` のすべてで `chat_v2_rooms` の `ended_at IS NULL AND expires_at > clock_timestamp()` を同一トランザクション内で確認する。期限到来後はミリ秒単位の終了直前競合でも commit 前に拒否（`ROOM_ENDED`）され、保存・配信されない。
- **ローカル期限監視**: 各インスタンスの `chatV2Socket.ts` が自インスタンス接続中ソケットの `expiresAt` を1〜2秒周期で監視し、期限到来を検知したら `chat_v2:room:ended` を通知してルーム購読解除・権限失効を行う。
- **講師手動終了**: 管理トークン認可後、単一トランザクションで `ended_at = clock_timestamp(), end_reason = 'manual_admin'`、`chat_v2_room_slots.room_id = NULL`、全5席クリア（`active_socket_id` スナップショット取得＋`socket_generation` インクリメント）を commit し、Postgres Adapter 経由で全インスタンスの該当ソケットへ `chat_v2:room:ended` を配信する。

## 7. 投稿トランザクション・ルーム分離配信・履歴同期（DES-CHAT-V2-006）

```mermaid
sequenceDiagram
  participant C as Browser (/chat/v2/)
  participant I as Socket.IO /chat-v2
  participant D as Shared PostgreSQL
  participant A as Postgres Adapter
  C->>I: chat_v2:message:send { roomId, comment }
  I->>D: BEGIN; LOCK room + 5 seats (ORDER BY seat_no)
  I->>D: Verify ended_at IS NULL & expires_at > clock_timestamp()
  I->>D: Verify seat_id, active_socket_id, socket_generation
  alt expired / ended / superseded / DB error
    I->>D: ROLLBACK
    I-->>C: ack { ok:false, error } (no broadcast)
  else valid
    I->>D: INSERT chat_v2_messages RETURNING id::text, ...
    I->>D: SELECT active_socket_id WHERE room_id=$1 AND active_socket_id IS NOT NULL
    I->>D: COMMIT
    I->>A: emit chat_v2:message:new to active_socket_ids only
    A-->>C: { roomId, message }
    I-->>C: ack { ok:true, message, delivery:'published'|'unconfirmed' }
  end
```

- **世代スコープ付きルーム分離配信（競合・同ルーム再参加遅延対策）**: 各ソケットは入室・再入室確定時に Socket.IO 内部の世代スコープ付きチャンネル `seat:${seatId}:gen:${socketGeneration}` へ参加し、退出・終了・世代更新時に即座に離脱する。投稿 commit 時は DB から抽出した対象ルーム有効席の `(seat_id, socket_generation)` チャンネル宛てのみへ配信する。これにより、(a) 退出・終了後の旧資格による受信、(b) 複製タブで失効した旧世代ソケットへの受信、(c) 同じルームへ退出後すぐ再参加した際の旧セッション向け遅延イベント混入をサーバー側で構造的に遮断する。
- **履歴順序**: `SELECT m.id::text AS id, m.room_id, m.username, m.comment, m.created_at FROM public.chat_v2_messages AS m WHERE m.room_id = $1 ORDER BY m.created_at DESC, m.id DESC LIMIT 20`（V1 で検証済みのテーブル修飾 BIGINT 数値順ソート）を取得し、昇順に反転して返却する。
- **Adapter 障害時**: V1 と同様にローカル限定フォールバック禁止。commit 前障害は `ADAPTER_UNAVAILABLE` で書込拒否、commit 後障害は `delivery: 'unconfirmed'`＋`chat_v2:delivery:degraded` を通知し、10秒周期の `chat_v2:history:sync` と再接続時 `chat_v2:rejoin` で欠落を回復する。

## 8. 複数インスタンス Adapter 比較・Vercel 配置・Protected Preview 設計（DES-CHAT-V2-007 / 009）

### 8.1 Postgres Adapter（既存再利用）vs Redis Adapter（教材候補）比較

| 評価軸                 | 案A: 既存 `@socket.io/postgres-adapter` 0.5.0 再利用（**採用**）                                                                                                                                                                                                               | 案B: `@socket.io/redis-adapter` 新規導入（将来切替候補）                                                           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| Neon Direct 接続数     | 既存 `PubSubClient` が単一 `LISTEN` 接続で `/` と `/chat-v2` の両 namespace を購読するため **追加 Direct 接続 0**。1インスタンス最大3接続（`max: 3`）+ 通常 CRUD 用 Pooled `max: 2`。Neon 0.25 CU（`max_connections` ≈ 112）上で教室規模（最大5部屋×5席=25接続）に収まる見込み | Neon Direct 接続は 0 になる（全 DB クエリが Pooled 接続のみ）が、別途マネージド Redis の接続上限・課金枠管理が発生 |
| 障害復旧               | `LISTEN/NOTIFY` は揮発性（at-most-once）。V1 実装済みの `pg_stat_activity` + `client.listenerCount('notification') > 0` 監視と自動再接続、10秒 `history:sync` で回復可能                                                                                                       | 標準 Redis Pub/Sub も同じく揮発性（at-most-once）で再送保証なし。履歴同期と fail-closed 設計が同様に必須           |
| Vercel `maxDuration`   | Function 上限到達で WebSocket が強制切断される点は共通。V2 の DB 永続席＋`rejoinToken` により別インスタンス再接続で同席再利用可能                                                                                                                                              | 同左（Adapter の違いでは `maxDuration` 制約は解消しない）                                                          |
| WebSocket ルーティング | 既存 `httpServer` をそのまま利用。Vercel 配置時のエントリポイント・パス整合は共通課題                                                                                                                                                                                          | 同左                                                                                                               |
| 公開保護・運用複雑度   | 外部サービス追加なし、既存 env（`CHAT_ADAPTER_DATABASE_URL`）・DDL（`051`）・テスト基盤を再利用でき、障害点が増えない                                                                                                                                                          | 新規外部サービス（Upstash 等）・追加秘密鍵・新規依存パッケージ・別ネットワーク障害系統が増える                     |

**選定理由**: 既存構成を優先し **案A（既存 `@socket.io/postgres-adapter` 再利用 + `/chat-v2` namespace）** を採用する。同時に `ChatV2Broadcaster` インターフェースで抽象化し、将来 Neon Direct 接続上限や高スループット要件が生じた場合でも Service / Model / Socket を変更せず Redis Adapter へ差し替え可能な構造とする。

### 8.2 Vercel 公式仕様に基づく配置方式と課題

2026年時点の Vercel Functions WebSockets（Fluid Compute）公式仕様に基づく評価：

1. **エントリポイントとパス**: Express + Socket.IO を Vercel Functions で動かす公式パターンは、HTTP サーバー（`createServer(app)`）を Function エントリ（例: `api/server.ts`）から `export default server` し、クライアント側 Socket.IO の `path` を Function パス配下（例: `/api/server/socket.io` または明示 rewrite 先）に一致させ、`transports: ['websocket']` を指定する方式である。
2. **現行リポジトリとの整合課題**: 現行リポジトリには `vercel.json` も `api/` ディレクトリもなく、`src/app.ts` の Express app がデプロイされている。V2 実装フェーズで Vercel Preview 対応を行う際は、既存ルート（`/`, `/todo`, `/todo-v2`, `/ai/`, `/ai/v2/`, `/chat`）と `/chat/v2/`・Socket.IO upgrade パスが競合しないルーティング構成を **Protected Preview 上で実測** して確定する（Zero Config で自動的に全パスと WebSocket upgrade が通ると仮定しない）。
3. **実行時間上限（`maxDuration`）と再接続**: WebSocket 接続は受入先 Function インスタンスへ pin されるが、`maxDuration`（Hobby 既定 300秒、Pro は設定可）到達時に強制切断される。再接続は別インスタンスへルーティングされ得るため、V2 の DB 永続席＋`chat_v2:rejoin` による自動再入室と履歴再取得が必須となる。
4. **Neon Direct 接続上限**: Vercel Preview で Function インスタンスが `N` 個同時稼働した場合、最大で約 `3N` の Direct 接続を消費し得る（通常 SQL は Pooled `max: 2`）。Preview 検証ではインスタンス数と Neon Direct 接続数を実測し、必要なら adapter pool の `max` を `2`（LISTEN 1 + publish 1）へ絞るチューニングを評価する。

### 8.3 保護済み Preview の安全な有効化設計（DES-CHAT-V2-009）

現行のローカル限定ガードを無条件に解除せず、V1 と V2 のゲートを完全分離する。

- **V1 ゲート**: 変更なし（`NODE_ENV === 'development' && CHAT_DEMO_ENABLED === 'true' && VERCEL_ENV === undefined` のみ）。
- **V2 ゲート（`chatV2Middleware.ts`）**:
  - **Production（`VERCEL_ENV === 'production'`）**: **常時停止**（環境変数フラグに関わらず `503 DEMO_DISABLED`）。
  - **ローカル開発**: `NODE_ENV === 'development' && CHAT_V2_DEMO_ENABLED === 'true' && VERCEL_ENV === undefined`。
  - **保護済み Preview 限定有効化（環境変数は認証の代替ではない）**:
    - 以下の環境変数フラグは誤公開を防ぐ**運用インターロック（起動制御）**であり、**実際の認証・認可の代替ではない**。実アクセスの認証・保護は Vercel プラットフォーム側の **Vercel Deployment Protection** が担う。
    - 許可条件（すべて必須、fail-closed）：
      1. `VERCEL_ENV === 'preview'`
      2. `CHAT_V2_PREVIEW_ENABLED === 'true'`（Vercel Dashboard の Preview スコープ限定）
      3. `CHAT_V2_PREVIEW_PROTECTION_VERIFIED === 'true'`（Deployment Protection が `GET /chat/v2/`、`GET /api/chat/v2/rooms`、WebSocket `Upgrade` すべてを未認証遮断することを事前実測した後に付与する運用確認フラグ）
      4. **Origin / Host 検証**: HTTP POST および Socket.IO ハンドシェイクで `Origin` が許可オリジン（`CHAT_V2_ALLOWED_ORIGINS` または同一デプロイ `https://${VERCEL_URL}`）と一致しない場合は拒否（CSWSH / CSRF 防止）。

## 9. ブラウザ UI 状態管理・重複排除・旧ルーム遅延遮断（DES-CHAT-V2-008）

### 9.1 状態遷移

- ルーム一覧状態: `IDLE → LOADING_ROOMS → READY | ERROR`
- 参加状態: `BROWSE_ONLY → CONNECTING → JOINING / REJOINING → JOINED | DISCONNECTED | ROOM_FULL | ROOM_ENDED | AUTH_ERROR | DISABLED`
- `DISCONNECTED` 中は送信ボタン・入力欄を無効化し、自動再送を行わない。Socket.IO 再接続時は `sessionStorage` に保存された `{ roomId, rejoinToken }` で自動的に `chat_v2:rejoin` を実行し、成功時に新しいローテート済み `rejoinToken` で `sessionStorage` を上書きして最新20件履歴を復元する。

### 9.2 遅延データ遮断と重複排除

- クライアントはルーム切替・退出・終了のたびに単調増加の `roomViewToken` をインクリメントし、`currentRoomId` と `messageMap` をリセットする。
- 受信した `chat_v2:message:new`、`chat_v2:room:status`、および非同期 `chat_v2:history:sync` 応答は、`payload.roomId === state.currentRoomId` かつ `capturedViewToken === state.roomViewToken` を満たさない限り破棄する（移動前ルームや別ルームからの遅延データを完全に遮断）。
- 履歴・ライブ配信・送信 ack の重複は 10 進 BIGINT 文字列 `id` をキーに `Map` へ upsert し、`Date.parse(createdAt)` → `BigInt(id)` 昇順でソートして最新20件へトリムする。
- Socket.IO リスナーは単一ソケット生成時に1回だけ登録し、再接続反復後もリスナー重複による二重描画を防止する。全描画は `document.createElement` + `textContent` のみで行う。

## 10. 未確定事項の比較検討と推奨案

| 項目                                    | 選択肢                                                                                                                                             | 利点                                                                                                                       | 欠点                                                                                                                                                        | 推奨案                                                                                                  |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **1. ルーム名・パスワードの文字数**     | A: ルーム名 1〜40 / PW 4〜64<br>B: ルーム名 1〜30 / PW 8〜64<br>C: ルーム名 1〜100 / PW 1〜128                                                     | A: 日本語タイトルに余裕があり授業演習でも入力しやすい<br>B: 高強度 PW<br>C: 自由度高                                       | A: 超長文不可<br>B: 授業の手動試験で8文字以上は煩雑<br>C: 1文字PWが脆弱・UI崩れ                                                                             | **案A**: ルーム名 trim 後 1〜40 code points、PW 4〜64 code points（前後空白禁止・trim しない）          |
| **2. 同名ルームの扱い**                 | A: 開催中も重複許可（UUID で識別）<br>B: 開催中のみ同名禁止（部分一意制約）<br>C: 終了済み含め永久禁止                                             | A: 演習時に複数受講者が「テスト」等で衝突しない・終了判定との一意制約競合なし<br>B: 見分けやすい<br>C: 完全一意            | A: 見た目が似る（一覧に終了予定時刻と短縮ID表示で緩和）<br>B: 期限切れ直後の部分一意制約が DB 時刻とズレる<br>C: 名前枯渇                                   | **案A**: 同名許可（UUID 識別＋一覧へ終了予定時刻と ID 末尾4桁を表示）                                   |
| **3. パスワードハッシュ方式**           | A: Node 標準 `crypto.scrypt`（16B ソルト）<br>B: `argon2`（外部ネイティブ依存）<br>C: `bcryptjs`                                                   | A: 追加依存0・Vercel/Linux 互換性100%・メモリ困難性あり<br>B: 最高強度<br>C: 普及                                          | A: パラメータ明示管理が必要<br>B: ネイティブビルド環境依存<br>C: 72バイト切捨て・追加依存                                                                   | **案A**: Node.js 標準 `crypto.scrypt`（`N=16384, r=8, p=1`, `keylen=32`, `timingSafeEqual`）            |
| **4. パスワード試行制限**               | A: DB 共有テーブル（5回失敗で5分ロック）<br>B: プロセス内メモリ制限<br>C: 制限なし                                                                 | A: 複数インスタンス/Vercel でも一貫して総当たり防止<br>B: 実装容易<br>C: 単純                                              | A: 失敗時に DB 1クエリ増<br>B: 複数台で容易に回避される<br>C: 総当たりに脆弱                                                                                | **案A**: `chat_v2_auth_attempts` で `(room_id, client_key_hash)` 単位に5回失敗/5分ロック                |
| **5. 再入室トークンの保存・更新・失効** | A: `sessionStorage` + DB SHA-256 + 再接続時ローテート + 退出/終了で即失効<br>B: `localStorage` + 固定トークン<br>C: HttpOnly Cookie                | A: タブ分離（1タブ1席）に完全適合・盗用再利用防止・旧Socket即失効<br>B: タブ閉鎖後も復元<br>C: XSS耐性高                   | A: タブを完全に閉じると同一タブ復元不可（席はルーム終了まで保持、要件通り）<br>B: 複数タブが同一席を奪い合い要件違反<br>C: 全タブ共有で1タブ1席を満たせない | **案A**: `sessionStorage` 保持 + DB は SHA-256 ハッシュのみ + `rejoin` 毎ローテート + 退出/終了で即失効 |
| **6. 終了済みルームと投稿の保存期間**   | A: 終了即閲覧遮断＋DB は授業期間保持（7日超を手動/運用SQLで削除）<br>B: 終了時に即物理 DELETE<br>C: 無期限保持                                     | A: 試験後の DB 証跡確認ができつつ容量膨張も制御可<br>B: 容量最小<br>C: 監査最長                                            | A: 運用削除手順が必要<br>B: 試験直後の DB 確認が困難<br>C: 容量増加                                                                                         | **案A**: 終了即アクセス遮断、物理行は証跡確認のため保持し、7日超過分を削除する運用 SQL を用意           |
| **7. 講師によるルーム終了方法**         | A: `CHAT_V2_ADMIN_TOKEN` 認可付き管理専用 HTTP API（未設定時 503）＋ SQL Runbook 併用<br>B: SQL Editor 手動 UPDATE のみ<br>C: 画面に終了ボタン表示 | A: 無認可公開を防ぎつつ全インスタンスへ即座に `room:ended` 配信可能・CLI/curl で即操作<br>B: API 攻撃面ゼロ<br>C: 操作容易 | A: 環境変数1つ管理が必要<br>B: 接続中ソケットへの即時通知が遅れる（次周期監視まで最大数秒）<br>C: 認可なし公開は要件違反                                    | **案A**: `X-Chat-V2-Admin-Token`（`timingSafeEqual`・未設定時 503 停止・UI非露出）＋ SQL Runbook 併用   |

## 11. エラー・セキュリティモデル（DES-CHAT-V2-009）

- すべてのエラー応答は固定の安全な日本語メッセージと列挙済みエラーコードのみを返し、SQL・スタックトレース・接続文字列・パスワードハッシュ・トークンを含めない。
- ログは `event`, `roomId`, `socketId`, `errorCode` の構造化メタデータに限定し、パスワード・`rejoinToken`・コメント本文・ユーザー名を一切出力しない。
- AI / Gemini モジュール（`src/apps/ai/*`, `@google/genai`）への参照を禁止し、静的監査テスト（`TST-CHAT-V2-39`）で継続検証する。

## 12. 未確定前提・検証必須事項

- 上記 §10 の7項目の推奨案は実装着手前に確定する。
- Vercel 上の最終ルーティング（`api/server.ts` vs Express エントリ統合）、Deployment Protection の WebSocket `Upgrade` 遮断挙動、Fluid Compute 実効 `maxDuration`、および Neon Direct 実接続上限は Protected Preview 実測（`TASK-CHAT-V2-E`）で確定する。
