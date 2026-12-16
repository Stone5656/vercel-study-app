# リアルタイムチャット 提出概要

最終更新: 2026-12-16

## 1. アプリ概要・位置付け

既存の Express 5 / TypeScript / EJS / PostgreSQL（Neon）Web アプリ（TOP・TODO V1/V2・AI V1/V2）に、Socket.IO（WebSocket 専用）および `@socket.io/postgres-adapter` を用いたリアルタイムチャット機能 `/chat`（および `/chat/`）を追加した。

- 利用者同士がユーザー名とコメントを入力して単一ルーム `lobby` で会話するテキストチャットであり、AI（Gemini / AI V1 / AI V2）による自動応答や呼び出しは一切行わない。
- 教材の正式な `01_request.md` 原文・WISH ID は未取得のため、`WISH-CHAT-001`〜`005` は依頼内容から整理した暫定分類として扱っている（詳細は [`01_request.md`](01_request.md)）。
- チャット画面と Socket.IO ハンドシェイクは既定停止（fail-closed）とし、`NODE_ENV=development`、`CHAT_DEMO_ENABLED=true`、`VERCEL_ENV` 未設定のすべてを満たすローカル環境でのみ有効化する。Vercel 環境でのチャット停止条件は維持している。

## 2. 要件とトレーサビリティ

仕様は PR #13（`b54d007`）で確定し、PR #14（`0322417`）で TASK-CHAT-A〜E として実装・検証した。

| 暫定 WISH     | 主な要件（`02_requirements.md`）        | 設計（`03_design.md`）        | 実装（`04_implementation.md`） | 主な試験（`05_test_spec.md` / `06_test_results.md`） |
| ------------- | --------------------------------------- | ----------------------------- | ------------------------------ | ---------------------------------------------------- |
| WISH-CHAT-001 | `REQ-CHAT-001, 002, 014`                | `DES-CHAT-001, 002, 006`      | TASK-CHAT-A, C, D              | `TST-01, 11, 14, 19, 22`                             |
| WISH-CHAT-002 | `REQ-CHAT-006, 007, 008, 013, 018, 020` | `DES-CHAT-002, 003, 005〜007` | TASK-CHAT-C, E                 | `TST-03, 04, 12, 15, 16, 26, 29, 32, 36`             |
| WISH-CHAT-003 | `REQ-CHAT-005, 009, 010, 012, 019, 020` | `DES-CHAT-003, 006`           | TASK-CHAT-B, D, E              | `TST-09, 10, 22〜25, 29, 38, 39`                     |
| WISH-CHAT-004 | `REQ-CHAT-003, 004, 011, 012, 017, 019` | `DES-CHAT-002, 004, 006`      | TASK-CHAT-C, D, E              | `TST-13, 17〜25, 27, 28, 30, 37, 38, 40`             |
| WISH-CHAT-005 | `REQ-CHAT-013, 015, 016, 018, 020`      | `DES-CHAT-001, 005, 007, 008` | TASK-CHAT-A, E                 | `TST-02, 05, 26〜36, 39, 40`                         |

## 3. 実装内容

- **HTTP / Socket.IO 統合・公開制御（TASK-CHAT-A）**:
  - [`src/httpServer.ts`](../../src/httpServer.ts) で Express app を包む単一 `node:http` サーバーへ Socket.IO（`transports: ['websocket']`, `maxHttpBufferSize: 16_384`, `serveClient: true`）を統合し、[`src/server.ts`](../../src/server.ts) から起動・`SIGINT`/`SIGTERM` 時にサーバーおよび共有 DB Pool を解放。
  - [`src/apps/chat/chatMiddleware.ts`](../../src/apps/chat/chatMiddleware.ts) で fail-closed ゲートを実装（無効時は `GET /chat` 503・Handshake `DEMO_DISABLED`、DB 呼出し0回）。
  - [`src/apps/chat/chatRouter.ts`](../../src/apps/chat/chatRouter.ts) / [`chatController.ts`](../../src/apps/chat/chatController.ts) 経由で [`views/chat/index.ejs`](../../views/chat/index.ejs) を描画し、静的資産 [`public/chat/chat.js`](../../public/chat/chat.js) / [`chat.css`](../../public/chat/chat.css) を配信。
- **データベース・非破壊 DDL（TASK-CHAT-B）**:
  - [`sql/chat/050_create_chat_tables.sql`](../../sql/chat/050_create_chat_tables.sql): `chat_messages`（`BIGINT GENERATED ALWAYS AS IDENTITY`、Unicode code point ベースの CHECK 制約、`(room_id ASC, created_at DESC, id DESC)` インデックス）と `chat_room_seats`（`lobby` 固定5行 `slot_no` 1〜5、有効接続一意部分インデックス）を事前カタログ照合付きで非破壊作成。
  - [`sql/chat/051_create_chat_adapter.sql`](../../sql/chat/051_create_chat_adapter.sql): `@socket.io/postgres-adapter` 0.5.0 用の `chat_socket_io_attachments` を非破壊作成・照合。
  - [`src/apps/chat/chatModel.ts`](../../src/apps/chat/chatModel.ts): 既存共有 `requirePool()` を再利用し、固定パラメータ化 SQL と単一トランザクションで席確保・更新・投稿保存・最新20件取得（`m.created_at DESC, m.id DESC` → 昇順返却）・条件付き解放・バッチ更新を実装。
- **入力検証・コミット後配信・5席リース・クライアントUI（TASK-CHAT-C / D）**:
  - ユーザー名 trim 後 1〜30 Unicode code points、コメント trim 後 1〜2,000 Unicode code points、JSON ペイロード全体 16 KiB 上限、未許可フィールド拒否をサーバー境界で検証。
  - `chat:join` はソケット単位直列化＋DB 行ロック（`ORDER BY slot_no ASC FOR UPDATE`）で全インスタンス合計5席を厳守。リース TTL 30秒・5秒間隔バッチ更新・UUID fencing token・入室中切断の補償解放を実装。
  - 投稿保存と配信宛先抽出を同一トランザクションで実施し、DB commit 後にのみ有効 `socket_id` 宛てへ配信。Adapter 障害時はローカル限定フォールバックせず `ADAPTER_UNAVAILABLE` または `delivery: 'unconfirmed'` を返却し、クライアント側の10秒周期 `chat:history:sync` と再入室で欠落を回復。
  - ブラウザは `textContent` のみで描画（`innerHTML` 禁止・EJS `<%-` 禁止）、10進 BIGINT ID による重複排除・時系列マージ（最大20件）、切断中の送信抑止・自動再送なし、満席時の手動再試行に対応。
- **複数プロセス配信基盤（TASK-CHAT-E）**:
  - `@socket.io/postgres-adapter` 0.5.0 へ専用 Direct/Session 接続（`CHAT_ADAPTER_DATABASE_URL`）の `pg.Pool` を割り当て、`pg.Pool` の公開インターフェースを改変せず `application_name` + `pg_stat_activity` + `pool.on('connect')` + `client.listenerCount('notification') > 0` で `LISTEN` クライアントの切断検知・自動復旧を実施。

## 4. 自動テスト結果（層別）

詳細は [`06_test_results.md`](06_test_results.md) を参照。

| 試験レイヤー                           | コマンド / 対象                                                       | 結果                                                                                            |
| -------------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 静的検査・ビルド                       | `pnpm typecheck && pnpm lint && pnpm format:check && pnpm build`      | **PASS**（エラー0件）                                                                           |
| サーバー単体・結合・既存回帰・静的監査 | `pnpm test` (`tests/server/**/*.test.ts`)                             | **118 / 118 PASS**（既存103 + Chat 15）                                                         |
| Playwright ブラウザ E2E（チャット）    | `pnpm exec playwright test tests/e2e/chat.spec.ts`                    | **4 / 4 PASS**（実ローカル WebSocket Socket.IO）                                                |
| Playwright ブラウザ E2E（全体回帰）    | `pnpm exec playwright test`                                           | **59 / 61 PASS**（TODO E2E 2件は外部DB接続待ちで timeout）                                      |
| 使い捨て PostgreSQL 16（DDL・席管理）  | `tests/integration/chat-db.test.ts`                                   | **4 / 4 PASS**（新規・再実行・不一致停止・BIGINT順・5席/fencing）                               |
| 独立2プロセス + 実 Postgres Adapter    | `tests/integration/chat-multi-process.test.ts`                        | **3 / 3 PASS**（双方向配信・5席競合・`SIGKILL`回収・`LISTEN`切断復旧、残存プロセス/一時DB 0件） |
| PR #14 CI チェック                     | `gh pr checks 14`（最新コミット `1ec67e7` / Squash マージ `0322417`） | **2 / 2 PASS**（`Vercel Preview Comments` / `Vercel – vercel-study-app`）                       |

## 5. 利用者による手動試験結果（2026-12-16 15:28 JST 報告）

ローカル2サーバー（ポート `3000` / `3001`）＋実 Neon を用いた利用者手動確認として、以下10項目の成功報告を受領した（エージェントによる独立再検証なし。自動テスト・Vercel 試験とは別層の証跡として扱う）。

1. `3000` と `3001` の両方でチャット画面を表示できる（成功）
2. 異なるポート間で双方向に投稿できる（成功）
3. 送信者を含め投稿が1件ずつ表示される（成功）
4. 再読み込み後も履歴が表示される（成功）
5. 両ポート合計で5人まで入室できる（成功）
6. 6人目は閲覧・投稿できない（成功）
7. 1人退室すると6人目が入室できる（成功）
8. 切断・再接続後に履歴が復元される（成功）
9. Neon に1投稿につき1行保存される（成功）
10. 既存 TOP・TODO・AI 機能が動作する（成功）

## 6. 未確認・未実施・BLOCKED 事項（合格扱いしない）

- **保護済み Vercel Preview 実測（`TST-33` — BLOCKED）**: Preview の認証保護が HTML・WebSocket upgrade の双方を覆うか、Function ルーティング、および実効 `maxDuration` による切断・再接続挙動は未確認。
- **Neon Direct 接続容量・Vercel ランタイム実測（`TST-34` — BLOCKED）**: 実 Neon Direct エンドポイントの同時接続上限・Vercel Node runtime / Fluid Compute / 実効 `maxDuration` は未実測。
- **実 Neon 手動試験の未報告範囲**: 対象 Neon の Project / Branch / Database 名、DDL（`050` / `051`）事前カタログ照合ログ、21件超・同一タイムスタンプ境界、XSS/文字数境界、強制終了（`SIGKILL`）後30秒失効回収、Adapter `LISTEN` 切断時の縮退・復旧の手動確認。
- **実 DB を使う TODO E2E 2件**: 全体 Playwright 実行時に外部 DB 接続待ちで timeout（サーバーテストの TODO V1/V2 回帰および利用者手動確認とは別扱い）。
- **教材正式 `01_request.md` 原文**: 正式原文・WISH ID は未取得のため暫定分類を維持。
- **将来課題**: 認証・ユーザー認可、複数ルーム、レート制限、投稿保持期間・削除ポリシー。

## 7. 提出用 URL 一覧

- リポジトリ: <https://github.com/Stone5656/vercel-study-app>
- 最新 `main` ブランチ: <https://github.com/Stone5656/vercel-study-app/tree/main>
- 仕様・設計 PR #13（Squash マージ済み `b54d007`）: <https://github.com/Stone5656/vercel-study-app/pull/13>
- 実装・検証 PR #14（Squash マージ済み `0322417`）: <https://github.com/Stone5656/vercel-study-app/pull/14>
- 要望書（暫定）: <https://github.com/Stone5656/vercel-study-app/blob/main/docs/chat/01_request.md>
- 要件定義書: <https://github.com/Stone5656/vercel-study-app/blob/main/docs/chat/02_requirements.md>
- 設計書: <https://github.com/Stone5656/vercel-study-app/blob/main/docs/chat/03_design.md>
- 実装手順書: <https://github.com/Stone5656/vercel-study-app/blob/main/docs/chat/04_implementation.md>
- 試験仕様書: <https://github.com/Stone5656/vercel-study-app/blob/main/docs/chat/05_test_spec.md>
- 試験結果記録書: <https://github.com/Stone5656/vercel-study-app/blob/main/docs/chat/06_test_results.md>
- 提出概要（本書）: <https://github.com/Stone5656/vercel-study-app/blob/main/docs/chat/submission.md>
- README（起動・環境変数手順）: <https://github.com/Stone5656/vercel-study-app/blob/main/README.md>
- SQL DDL・適用手順: <https://github.com/Stone5656/vercel-study-app/blob/main/sql/README.md> / <https://github.com/Stone5656/vercel-study-app/blob/main/sql/chat/050_create_chat_tables.sql> / <https://github.com/Stone5656/vercel-study-app/blob/main/sql/chat/051_create_chat_adapter.sql>

> 注: Vercel の公開 URL は認証保護・ルーティング・実効 `maxDuration`（`TST-33` / `TST-34`）が未確認であり、チャット機能も Vercel 上では既定停止（fail-closed）を維持しているため、提出用の動作確定 URL としては提示しない。
