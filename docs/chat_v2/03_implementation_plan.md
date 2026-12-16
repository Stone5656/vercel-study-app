# リアルタイムチャット V2 実装計画書

最終更新: 2026-12-16
対応文書: [`01_requirements.md`](01_requirements.md) / [`02_design.md`](02_design.md) / [`04_test_results.md`](04_test_results.md)

## 1. 全体方針と事前前提

- 本計画は **PR マージ（仕様・未確定事項7件の合意）後** の別実装ブランチ（例: `feature/chat-v2-implementation`）で、TASK-CHAT-V2-A〜E の順に小さく実装・検証・レビュー・コミットするための工程表である。
- 今回の文書作成 PR ではコード実装、依存パッケージ追加、実 Neon 操作、Vercel 設定変更、外部サービス作成を行わない。
- V1（`src/apps/chat/*`, `views/chat/*`, `public/chat/*`, `sql/chat/*`, デフォルト namespace `/`）および TOP・TODO V1/V2・AI V1/V2 の動作・テーブルを変更しない。
- 自動 DB テストは常に使い捨て Docker PostgreSQL 16 コンテナに対して実行し、実 Neon へは自動適用しない。

## 2. 工程一覧とトレーサビリティ

| TASK ID        | 工程概要                                                   | 対応 REQ ID             | 対応 DES ID        | 対応 TST ID                | 依存 |
| -------------- | ---------------------------------------------------------- | ----------------------- | ------------------ | -------------------------- | ---- |
| TASK-CHAT-V2-A | V1 確認・V2 DDL・ルーム一覧・作成・維持時間・最大5部屋     | 001〜005, 017〜019, 022 | 001〜004, 008, 009 | TST-CHAT-V2-01〜11         | なし |
| TASK-CHAT-V2-B | パスワード照合・試行制限・入室・永続5席・満席・明示退出    | 006〜009, 019, 021, 022 | 002, 003, 005, 009 | TST-CHAT-V2-12〜21         | A    |
| TASK-CHAT-V2-C | ルーム別履歴・投稿・commit 後分離配信・ルーム移動遅延遮断  | 009〜011, 019, 021      | 002, 003, 006, 008 | TST-CHAT-V2-22〜27         | B    |
| TASK-CHAT-V2-D | 切断中席保持・同席再接続・トークン更新・終了処理・重複排除 | 011〜014, 020           | 005, 006, 008, 010 | TST-CHAT-V2-28〜32, 35, 36 | B, C |
| TASK-CHAT-V2-E | 複数インスタンス競合検証・Vercel Preview 計画・全体回帰    | 015〜017, 021           | 007, 009           | TST-CHAT-V2-33〜42         | A〜D |

## 3. 各工程の詳細

### TASK-CHAT-V2-A: V1 確認・V2 ルーム一覧・作成・維持時間・最大5部屋

- **目的**: 既存 V1 と干渉しない独立基盤（`src/apps/chat_v2/`）、V2 専用 DDL、fail-closed ゲート、ルーム一覧・作成（維持時間1〜60分整数・最大5部屋）を構築する。
- **変更・追加対象ファイル**:
  - `sql/chat_v2/060_create_chat_v2_tables.sql`, `sql/README.md`
  - `src/apps/chat_v2/chatV2Types.ts`, `chatV2Middleware.ts`, `chatV2Validator.ts`, `chatV2Crypto.ts`, `chatV2RoomModel.ts`, `chatV2RoomService.ts`, `chatV2Controller.ts`, `chatV2Router.ts`
  - `src/app.ts`（`createChatV2Router()` のマウント追加のみ）, `views/index.ejs`（`/chat/v2/` リンク追加候補）
  - `views/chat_v2/index.ejs`, `public/chat_v2/chat-v2.css`, `public/chat_v2/api.js`, `public/chat_v2/state.js`, `public/chat_v2/renderer.js`, `public/chat_v2/main.js`
  - `tests/server/chat-v2-rooms.test.ts`, `tests/integration/chat-v2-db.test.ts`
- **実装内容**:
  - V2 DDL に5テーブル（`chat_v2_rooms`, `chat_v2_room_slots` 5行固定, `chat_v2_room_seats`, `chat_v2_messages`, `chat_v2_auth_attempts`）と厳格カタログ照合（不一致時はロールバック停止）を実装する。
  - `GET /chat/v2/`（`/chat/v2`）、`GET /api/chat/v2/rooms`、`POST /api/chat/v2/rooms` を実装し、維持時間の未入力・0・61・小数・文字列を拒否する。
  - `chat_v2_room_slots ORDER BY slot_no ASC FOR UPDATE` による原子的5部屋制限（0人ルームもカウント、期限切れ枠の自動回収）と、`scrypt` パスワードハッシュ化・作成者の非自動入室を実装する。
  - `src/app.ts` で `createChatV2Router()` を共通 `express.json()` より前にマウントし、V2 専用 16 KiB JSON パーサが先んじて動作するようにする。
  - `src/httpServer.ts` の共有 Postgres Adapter 初期化条件を `isV1Enabled() || isV2Enabled()` へ分離し、V1 停止・V2 有効時にも Adapter が起動するようにする。
  - `chatV2Crypto.ts` に非同期 `crypto.scrypt`（OWASP 強度 `N=131072, r=8, p=1`, `maxmem=256MiB`）と同時実行制限セマフォを実装する。
- **確認コマンド・期待結果**:
  - `pnpm test` / 使い捨て PG16 `tests/integration/chat-v2-db.test.ts` で、DDL 新規・再適用・不一致停止、維持時間境界、0人開催中カウント、4部屋時同時作成の1件成功・1件 `409`、V1 不変を確認。
- **切り分けポイント**:
  - `/chat/v2/` が 404 → `src/app.ts` のマウント順確認。
  - V2 POST の JSON 超過が TODO 側エラー形式になる → V2 専用 16 KiB パーサとエラーハンドラの登録順確認。

### TASK-CHAT-V2-B: パスワード照合・入室・席管理・満席処理

- **目的**: Socket.IO 専用 namespace `/chat-v2` 経由のパスワード照合、共有試行制限、各ルーム最大5席の原子的確保、明示退出を構築する。
- **変更・追加対象ファイル**:
  - `src/httpServer.ts`（`io.of('/chat-v2')` への `attachChatV2Socket` 接続追加。既存 `/` V1 は変更なし）
  - `src/apps/chat_v2/chatV2SeatModel.ts`, `chatV2SessionService.ts`, `chatV2Socket.ts`
  - `public/chat_v2/socketClient.js`, `public/chat_v2/main.js`, `public/chat_v2/renderer.js`
  - `tests/server/chat-v2-session.test.ts`, `tests/integration/chat-v2-db.test.ts`（席管理ケース追記）
- **実装内容**:
  - `chat_v2:join({ roomId, username, password })` で試行制限確認 → `scrypt` + `timingSafeEqual` 照合 → ルーム開催中確認＋5席 `FOR UPDATE` ロック → 空き席確保＋256-bit `rejoinToken`（DB は SHA-256 ハッシュ）発行・最新20件返却を実装する。
  - 未入室接続による `chat_v2:message:send` / `chat_v2:history:sync` を `NOT_JOINED` 拒否する。
  - `chat_v2:leave` で1席即時解放し、`chat_v2:room:status` を同ルーム有効接続へ配信する。
- **確認コマンド・期待結果**:
  - 正しいパスワードのみ入室成功、誤パスワードで試行回数加算・連続失敗で `RATE_LIMITED`、4席使用中の2件同時入室で1件成功・1件 `ROOM_FULL`、明示退出で空き回復。

### TASK-CHAT-V2-C: ルーム別履歴・投稿・配信・ルーム移動

- **目的**: DB コミット後のルーム限定配信、最新20件昇順履歴、1タブ1ルーム制約、および移動前ルームからの遅延データ遮断を構築する。
- **変更・追加対象ファイル**:
  - `src/apps/chat_v2/chatV2MessageModel.ts`, `chatV2MessageService.ts`, `chatV2Socket.ts`
  - `public/chat_v2/state.js`, `public/chat_v2/socketClient.js`, `public/chat_v2/renderer.js`
  - `tests/server/chat-v2-messages.test.ts`, `tests/e2e/chat-v2.spec.ts`（基本送受信・ルーム分離・移動ケース）
- **実装内容**:
  - `chatV2MessageModel.insertMessageWithValidation()` でルーム開催中・席 ID・`active_socket_id`・`socket_generation` を同一トランザクションで検証後に `INSERT RETURNING` し、同ルームの `active_socket_id IS NOT NULL` のみへ commit 後配信する。
  - DB 失敗時は配信0件・固定安全エラー。履歴は `ORDER BY m.created_at DESC, m.id DESC LIMIT 20` を昇順反転して返却する。
  - ルーム移動時は旧ルーム明示退出＋クライアント `roomViewToken` 更新を行い、別ルームおよび移動前ルームからの遅延 `chat_v2:message:new` / `history:sync` 応答を破棄する。
- **確認コマンド・期待結果**:
  - ルーム A の投稿がルーム B へ一切表示されないこと、移動前に遅延到着したルーム A のイベントがルーム B 画面に表示されないこと、DB 例外時に配信0件であることを検証。

### TASK-CHAT-V2-D: 切断中の席保持・再接続・ルーム終了・重複排除

- **目的**: 通信切断・タブ終了でも席を保持し、開催中の同タブ再接続で同席再利用・トークン更新・旧 Socket 強制失効を実現し、ルーム終了（自然期限・講師手動終了）後の全面遮断と重複排除を完成させる。
- **変更・追加対象ファイル**:
  - `src/apps/chat_v2/chatV2SeatModel.ts`, `chatV2SessionService.ts`, `chatV2RoomModel.ts`, `chatV2RoomService.ts`, `chatV2Controller.ts`, `chatV2Router.ts`, `chatV2Socket.ts`
  - `public/chat_v2/state.js`, `public/chat_v2/socketClient.js`, `public/chat_v2/renderer.js`
  - `tests/server/chat-v2-reconnect-expiry.test.ts`, `tests/e2e/chat-v2.spec.ts`（切断・再接続・終了・重複排除追記）
- **実装内容**:
  - `disconnect` 時は `seat_id` / `rejoin_token_hash` を維持し、世代一致条件で `active_socket_id = NULL` のみ更新する。切断中のクライアント送信 UI を無効化する。
  - `chat_v2:rejoin({ roomId, rejoinToken })` で同席を再利用しつつ30秒1回猶予付きでトークンをローテート（`chat_v2:token:ack` で即消去）し、ack 消失からの復旧と複製タブ時の旧 Socket 強制失効（`chat_v2:session:superseded`＋自動再接続停止）を実装する。
  - 配信宛先を世代スコープ付きチャンネル（`seat:${seatId}:gen:${socketGeneration}`）に限定し、退出・終了・同ルーム再参加時の旧資格受信と遅延混入を防止する。
  - ローカル期限監視（1〜2秒周期）と講師手動終了エンドポイント（`X-Chat-V2-Admin-Token` 必須、未設定時 503）を実装し、終了後は再入室・履歴・投稿・新着をすべて `ROOM_ENDED` で拒否する。
  - 履歴・ライブ・ack 競合を 10 進 BIGINT ID で upsert・重複排除・最新20件維持する。
- **確認コマンド・期待結果**:
  - 切断しても席数が減らず、同タブ再接続で同じ `seatNo`/`seatId` を再利用すること、旧トークン再利用と旧 Socket 投稿が拒否されること、終了直前の投稿競合でも期限後は保存・配信されないことを検証。

### TASK-CHAT-V2-E: 複数インスタンス・Vercel Preview・回帰試験

- **目的**: 独立2プロセス＋共有使い捨て PostgreSQL 16＋実 `@socket.io/postgres-adapter` による全分散不変条件の実証、保護済み Vercel Preview 検証計画の実施準備、および既存全機能の回帰確認を完了する。
- **変更・追加対象ファイル**:
  - `tests/integration/chat-v2-worker-entry.ts`, `tests/integration/chat-v2-multi-process.test.ts`
  - `docs/chat_v2/04_test_results.md`, `README.md`
  - （Vercel Preview 実測が必要な場合のみ別途承認後に）エントリポイント/ルーティング提案
- **重点検証シナリオ**:
  1. 異なる2プロセスからの**同時ルーム作成**（4部屋→2件同時作成で片方のみ成功）
  2. 異なる2プロセスからの**同時入室**（4席→2件同時入室で片方のみ成功）
  3. プロセス1で入室→切断→プロセス2へ**再接続時の同席再利用**＋トークンローテート＋旧プロセス側 Socket 強制失効
  4. **終了直前の投稿競合**（期限到来または講師手動終了と投稿が同時到達した際、終了後なら保存・配信0件、終了前なら終了前のみ保存し終了後の新着受信禁止）
  5. **旧ルームからの遅延配信遮断**（別プロセスから旧ルームへ遅延送信されたイベントが移動後画面に表示されない）
  6. **V1 停止・V2 有効時の Adapter 動作**（V1 は 503 / `DEMO_DISABLED` のまま、V2 2プロセス間で Postgres Adapter 配信・競合制御が動作）
  7. Adapter `LISTEN` 切断時の fail-closed（ローカル限定フォールバックなし）→ 10秒 `history:sync` 回復 → 自動復旧
  8. 既存 V1 `/chat`（V2 の5部屋に数えない）・TOP・TODO V1/V2・AI V1/V2・404 回帰確認
- **保護済み Vercel Preview 検証計画**:
  1. Vercel Dashboard で Deployment Protection が Preview の HTML（`/chat/v2/`）、HTTP API（`/api/chat/v2/rooms`）、および WebSocket `Upgrade` リクエストを未認証遮断することを確認する。
  2. Node runtime・Fluid Compute・実効 `maxDuration`・Neon Direct 接続枠（`max_connections`）を記録する。
  3. 保護確認後のみ Preview スコープ限定で `CHAT_V2_PREVIEW_ENABLED=true`, `CHAT_V2_PREVIEW_PROTECTION_VERIFIED=true`, `CHAT_ADAPTER_DATABASE_URL`（検証用 Neon ブランチ Direct URL）を設定し、接続・2タブ会話・再接続同席再利用・`maxDuration` 切断復帰を実測して `04_test_results.md` へ記録する。Production は常時停止を維持する。

## 4. 共通作業サイクルと停止条件

- 各 TASK 終了時に該当テストおよび `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test`, `pnpm build`, `git diff --check` を実行し、セルフレビューで重大指摘を解消してから TASK 単位でコミットする。
- **停止条件**:
  - DDL カタログ不一致、原子的5部屋/5席競合試験の失敗、旧 Socket 失効漏れ、または Adapter 障害時のローカル限定フォールバックが発生した場合は次工程へ進まず修正する。
  - 実 Neon への DDL 適用・Vercel Preview 設定変更は明示的な承認なしに自動実行しない。
