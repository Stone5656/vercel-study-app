# リアルタイムチャット 試験結果記録書

## 1. 現在の状態

`feature/realtime-chat-implementation` ブランチ上で TASK-CHAT-A〜E の実装およびローカル各層（Unit/Server・Playwright E2E・使い捨て PostgreSQL 16・ローカル2プロセス＋実 `@socket.io/postgres-adapter`）の自動検証を完了した。

2026-12-16 15:28 JST には、利用者からローカル2ポート（`3000` / `3001`）＋実 Neon での手動試験（画面表示・異なるポート間双方向投稿・送信者含む1件表示・再読み込み後履歴・両ポート合計5人入室/6人目制限/1人退室後の再入室・切断再接続後の履歴復元・Neon 1投稿1行保存・既存 TOP/TODO/AI 回帰）の成功報告を受領した（エージェントによる独立再検証なし、対象 Neon ブランチ名/DB名および DDL カタログ照合出力は未報告のため未確認）。

実 Neon での未報告項目（強制終了後30秒失効回収・Adapter 障害復旧・21件超/同一タイムスタンプ境界・XSS手動確認等）および保護済み Vercel Preview での実測（`TST-33`、および `TST-34` の実 Neon Direct 接続上限・Vercel 実効 `maxDuration` 確認項目）は引き続き **未確認 / BLOCKED** であり、チャット機能は既定停止（fail-closed: `NODE_ENV=development` かつ `CHAT_DEMO_ENABLED=true` かつ `VERCEL_ENV` 未設定時のみローカル許可）を維持している。

## 2. 実行環境

| 項目                                       | 記録                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Branch / merged commit                     | `main` `0322417`（PR #14 `feature/realtime-chat-implementation` Squash マージ済み / 起点 `b54d007`）        |
| 実施日時（タイムゾーン）                   | 自動検証: 2026-12-16 13:30〜15:05 JST (`+09:00`) / 利用者手動報告: 2026-12-16 15:28 JST (`+09:00`)          |
| Node.js / pnpm                             | Node.js `v26.14.0` / pnpm `12.8.1`                                                                          |
| 導入パッケージ                             | `socket.io@4.8.4`, `@socket.io/postgres-adapter@0.5.0`, `socket.io-client@4.8.4` (devDependencies)          |
| ローカル検証 DB                            | 使い捨て Docker コンテナ `postgres:16-alpine`（一時DBをテストごとに作成・破棄。エージェントは Neon 未接続） |
| 実 Neon ブランチ / DDL                     | 利用者手動試験で保存・動作成功報告あり（ブランチ名・DB名・DDL事前カタログ照合ログは未報告、独立再検証なし） |
| Vercel project/runtime/maxDuration         | 未確認（`TST-33` / `TST-34` の実機部分は BLOCKED / NOT RUN）                                                |
| Preview protection (page/socket handshake) | 未確認（既定停止を維持）                                                                                    |

## 3. 層別実行サマリー

| 試験レイヤー                                | 実行コマンド                                                                                            | 結果                                                           | 備考・制約                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1. Unit / Server (Mock & Socket.IO)         | `pnpm test` (`tsx --test tests/server/**/*.test.ts`)                                                    | **118 / 118 PASS**（既存103 + Chat新規15）                     | ローカル単一プロセス・モックModel/Broadcaster。Neon・Vercelの適合を証明しない                          |
| 2. 静的検査・ビルド                         | `pnpm typecheck && pnpm lint && pnpm format:check && pnpm build`                                        | **PASS**（エラー0件）                                          | TypeScript 厳格型検査・ESLint・Prettier・`tsc` ビルドすべて通過                                        |
| 3. Browser E2E (Chat)                       | `pnpm exec playwright test tests/e2e/chat.spec.ts --output=/tmp/playwright-test-results`                | **4 / 4 PASS**                                                 | 実Chromium + 実EJS + `public/chat/chat.js` + 実ローカル WebSocket Socket.IO                            |
| 4. Browser E2E (全体回帰)                   | `pnpm exec playwright test --output=/tmp/playwright-test-results`                                       | **59 / 61 PASS**（`todo.spec.ts` / `todo-v2.spec.ts` 2件失敗） | Home / AI V1 / AI V2 / Chat 全59件PASS。TODO E2E 2件はローカル`.env`の外部DB接続待ちでtimeout          |
| 5. Disposable PostgreSQL 16 (DDL/Seat)      | `TEST_POSTGRES_URL=<disposable-pg16> pnpm exec tsx --test tests/integration/chat-db.test.ts`            | **4 / 4 PASS**                                                 | 実PostgreSQL 16 でDDL新規・再適用・不一致停止・BIGINT履歴順・5席原子的確保・fencingを検証              |
| 6. Local 2-Process + Postgres Adapter       | `TEST_POSTGRES_URL=<disposable-pg16> pnpm exec tsx --test tests/integration/chat-multi-process.test.ts` | **3 / 3 PASS**（残存プロセス0件・一時DB 0件）                  | 独立2Nodeプロセス + 実`@socket.io/postgres-adapter` 0.5.0 + 共有使い捨てPostgreSQL 16                  |
| 6.5 PR #14 CI Checks                        | `gh pr checks 14`（最新コミット `1ec67e7` / Squash マージ `0322417`）                                   | **2 / 2 PASS**                                                 | `Vercel Preview Comments` / `Vercel – vercel-study-app` ともに成功。`.github/workflows/` は未配置      |
| 7. Operator Manual (Local 3000/3001 + Neon) | 利用者による手動試験（ポート `3000`/`3001`・ブラウザ・実 Neon）                                         | **報告10項目 PASS（利用者報告）** / 他項目は未確認             | 2026-12-16 15:28 JST 利用者報告。エージェント独立再検証なし。ブランチ/DB名・障害系・21件境界等は未確認 |
| 8. Protected Vercel Preview                 | 未実施                                                                                                  | **BLOCKED**                                                    | 保護済みPreview環境・Direct Neon接続枠・Function maxDurationの実測アクセスが必要                       |

## 3.5 利用者による実 Neon 手動試験結果（2026-12-16 15:28 JST 報告）

以下は**利用者によるローカル2サーバー（ポート `3000` / `3001`）＋実 Neon を用いた手動確認報告**であり、自動テスト・使い捨て PostgreSQL 試験・Vercel Preview 試験とは別層の証跡として記録する。エージェントは実 Neon へ接続・再検証していない。

| No. | 手動確認項目                                | 報告結果（利用者） | 関連 TST（手動確認範囲） | 備考・未確認範囲                                                          |
| --- | ------------------------------------------- | ------------------ | ------------------------ | ------------------------------------------------------------------------- |
| 1   | `3000` と `3001` の両方でチャット画面を表示 | 成功               | `TST-01`                 | Preview ルーティング（`TST-33`）は対象外・未確認                          |
| 2   | 異なるポート間で双方向に投稿できる          | 成功               | `TST-26`                 | 実 Neon での Adapter 障害切断/復旧（`TST-31`/`TST-32`）は未確認           |
| 3   | 送信者を含め投稿が1件ずつ表示される         | 成功               | `TST-03`, `TST-24`       | 履歴取得遅延との同時競合（`TST-23`）の実 Neon 手動確認は未確認            |
| 4   | 再読み込み後も履歴が表示される              | 成功               | `TST-09`（一部）         | 21件超および同一タイムスタンプ境界（`TST-09`/`TST-10`）の手動確認は未確認 |
| 5   | 両ポート合計で5人まで入室できる             | 成功               | `TST-18`, `TST-27`       | 同時競合バリア試験は使い捨て PG16 自動試験のみで確認                      |
| 6   | 6人目は閲覧・投稿できない                   | 成功               | `TST-19`                 | なし                                                                      |
| 7   | 1人退室すると6人目が入室できる              | 成功               | `TST-20`                 | 強制終了後30秒失効回収（`TST-21`）の実 Neon 手動確認は未確認              |
| 8   | 切断・再接続後に履歴が復元される            | 成功               | `TST-22`                 | Vercel Function タイムアウト強制切断（`TST-33`）は未確認                  |
| 9   | Neon に1投稿につき1行保存される             | 成功               | `TST-04`                 | 対象 Neon ブランチ名・DB名・DDL事前カタログ照合ログは未報告（未確認）     |
| 10  | 既存 TOP・TODO・AI 機能が動作する           | 成功               | `TST-05`                 | 404/不正JSON境界の手動確認報告はなし（自動テストで別途確認済み）          |

**手動試験における未確認項目（合格扱いしない）**:

- 対象 Neon の Project / Branch / Database 名、および `050_create_chat_tables.sql` / `051_create_chat_adapter.sql` の事前カタログ照合ログ
- 実 Neon 上での XSS 文字列手動表示確認、文字数境界（30/2000文字・16KiB超過）、強制終了（`SIGKILL`）後の30秒リース回収、Adapter `LISTEN` 切断時の縮退/復旧、21件超の履歴トリム
- 保護済み Vercel Preview の認証保護（HTML / WebSocket upgrade）・ルーティング・実効 `maxDuration`・実 Neon Direct 接続上限（`TST-33`, `TST-34`）

## 4. 実装中に検出・修正した不具合

1. **`TST-10`（使い捨て PostgreSQL 16 で検出）**: `SELECT id::text AS id ... ORDER BY created_at DESC, id DESC` において、PostgreSQL が `ORDER BY id` を出力エイリアス（`TEXT`型）として解決し辞書順ソート（`'14'` が先頭）になっていた不具合を検出。テーブルエイリアス修飾 `ORDER BY m.created_at DESC, m.id DESC` に修正し、再テストで BIGINT 数値順・インデックス利用を確認した。
2. **`TST-26`（2プロセス結合テストで検出）**: `src/httpServer.ts` で `pg.Pool.connect` を引数なし `async () => ...` で上書きしていたため、`pg-pool` 内部の `pool.query()` がコールバック形式 `this.connect(cb)` を呼んだ際に永久待機となるハングを検出。モンキーパッチを廃止し、`application_name` ベースの `pg_stat_activity` プローブ、`pool.on('connect')` / `client.on('end'|'error')`、および `connectionTimeoutMillis` / `query_timeout` へ修正。あわせてテスト側の ack・接続・子プロセス・各 `it()` に明示タイムアウトとプロセスグループ単位の確実な終了処理を追加し、3ケース個別実行および一括実行すべて通過・残存プロセス0件を確認した。
3. **最終レビューで検出・修正**: (a) `src/httpServer.ts` の `client.on('end')` で通常のアイドル接続解放が誤って `markUnhealthy()` を発火しないよう `client.listenerCount('notification') > 0` で `LISTEN` 専用クライアントを判別、(b) 遅延プローブ `setTimeout` の追跡・解放と `io.close()` 前のシャットダウン状態遷移を追加、(c) `src/apps/chat/chatSocket.ts` の `chat:leave` で進行中の `state.joinPromise` 完了を待ってから席解放するよう競合を解消、(d) `src/server.ts` の終了ハンドラで共有 DB `pool.end()` を追加、(e) `TST-31/39` で両ワーカーの `LISTEN` セッション復帰を確認してからクロスプロセス配信を検証するよう安定化。修正後に全層（使い捨てPG16・2プロセス結合7/7、サーバー118/118、Playwright Chat E2E 4/4、typecheck/lint/format/build）を再検証しすべて通過した。

## 5. TST-01〜TST-40 詳細記録

| TST    | 状態    | 検証レイヤー                                            | 実測結果・証跡（認証情報・投稿本文なし）                                                                                                                                     | 制限事項 / 次アクション                                                   |
| ------ | ------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| TST-01 | PASS    | Unit/Server, Browser E2E, Manual (利用者報告)           | `chat-app.test.ts`, `chat.spec.ts`: `GET /chat`・`/chat/` 200、EJS描画、CSS/JS/`socket.io.js` 配信、WebSocket接続確認。利用者手動: 3000/3001画面表示成功                     | Preview ルーティングは `TST-33` で別途確認（未確認）                      |
| TST-02 | PASS    | Unit/Server                                             | `tests/server/chat-app.test.ts`: フラグ未設定/false/production/VERCEL_ENV設定時に `GET /chat` 503、Handshake拒否 `DEMO_DISABLED`、DB呼出0回                                  | 実Preview保護は `TST-33` で別途確認（未確認）                             |
| TST-03 | PASS    | Unit/Server, Browser E2E, Manual (利用者報告)           | `chat-service-socket.test.ts`, `chat.spec.ts`: 2クライアント双方向送受信で送信者含む1件表示。利用者手動: 3000/3001双方向・1件表示成功（独立再検証なし）                      | 実Neon障害系は未確認                                                      |
| TST-04 | PASS    | Unit/Server, Multi-Process (PG16), Manual (利用者報告)  | `chat-service-socket.test.ts`, `chat-multi-process.test.ts`: 受理投稿数=DB行数、IDは10進BIGINT文字列。利用者手動: Neonに1投稿1行保存成功（ブランチ/DB名未報告）              | Neonブランチ/DB名・DDL照合ログは未確認                                    |
| TST-05 | PASS    | Unit/Server, Browser E2E (部分), Manual (利用者報告)    | `pnpm test` 118/118 PASS。E2E 59/61 PASS（TODO E2E 2件は外部DB接続待ちtimeout）。利用者手動: 既存TOP・TODO・AI動作確認成功（独立再検証なし）                                 | TODO E2E 2件の自動再実行は未確認                                          |
| TST-06 | PASS    | Disposable PostgreSQL 16                                | `tests/integration/chat-db.test.ts`: 空DBへ `050`/`051` 適用成功、5スロット(1..5)、Unicode code point CHECK（絵文字30/2000境界）、attachment表確認                           | 実Neonでのカタログ照合ログは未確認                                        |
| TST-07 | PASS    | Disposable PostgreSQL 16                                | `tests/integration/chat-db.test.ts`: `050`/`051` の2回連続適用が冪等成功、5スロット・adapter表正常                                                                           | 実Neonでの再適用確認は未確認                                              |
| TST-08 | PASS    | Disposable PostgreSQL 16                                | `tests/integration/chat-db.test.ts`: 型違い・index昇降順違い・adapter表違いに対し例外送出でロールバック、既存オブジェクト無変更（DROP/ALTERなし）                            | なし                                                                      |
| TST-09 | PASS    | Disposable PG16, Browser E2E, Manual (利用者報告・一部) | `chat-db.test.ts`, `chat.spec.ts`: 0件・1件・20件・25件履歴から最新20件を古い順で取得・表示。利用者手動: 再読み込み後の履歴表示成功                                          | 21件超の実Neon手動確認は未確認                                            |
| TST-10 | PASS    | Disposable PostgreSQL 16                                | `chat-db.test.ts`: 同一タイムスタンプ24件に対し `m.created_at DESC, m.id DESC` で決定的に最新20件抽出し昇順返却（初回検出バグ修正後PASS）                                    | なし                                                                      |
| TST-11 | PASS    | Unit/Server                                             | `tests/server/chat-validation.test.ts`: username trim後 1/30（絵文字含む）受理、0/31/空白のみ/型違い/余剰項目をDB前に `VALIDATION_ERROR` 拒否                                | なし                                                                      |
| TST-12 | PASS    | Unit/Server                                             | `tests/server/chat-validation.test.ts`: comment trim後 1/2000（絵文字含む）受理、0/2001/空白のみ/型違いをDB前に `VALIDATION_ERROR` 拒否                                      | なし                                                                      |
| TST-13 | PASS    | Unit/Server                                             | `chat-validation.test.ts`, `chat-service-socket.test.ts`: 16KiB超過 `PAYLOAD_TOO_LARGE`、余剰項目拒否、不正送信後もソケット継続利用可                                        | なし                                                                      |
| TST-14 | PASS    | Unit/Server (静的), Browser E2E                         | `chat-app.test.ts`, `chat.spec.ts`: `<script>`/`<img onerror>` を `textContent` のみで文字列表示、スクリプト未実行（`window.__xss === undefined`）                           | なし                                                                      |
| TST-15 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: deferred Promise で INSERT commit 遅延中は ack/broadcast 0件、commit 解決後にのみ配信・ack返却                                                | なし                                                                      |
| TST-16 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: DB例外時に固定 `DB_UNAVAILABLE` のみ返却、配信0件、内部情報漏洩なし                                                                           | なし                                                                      |
| TST-17 | PASS    | Unit/Server, Disposable PostgreSQL 16                   | `chat-service-socket.test.ts`, `chat-db.test.ts`: 未参加・失効・旧fencing token での send/history sync を `NOT_JOINED` 拒否                                                  | なし                                                                      |
| TST-18 | PASS    | Unit/Server, PG16, Browser E2E, Manual (利用者報告)     | `chat-service-socket.test.ts`, `chat-db.test.ts`, `chat.spec.ts`: 同時5接続入室成功、DB有効席最大5。利用者手動: 3000/3001合計5人入室成功                                     | なし                                                                      |
| TST-19 | PASS    | Unit/Server, PG16, Browser E2E, Manual (利用者報告)     | `chat-service-socket.test.ts`, `chat-db.test.ts`, `chat.spec.ts`: 6接続目 `ROOM_FULL` 拒否。利用者手動: 6人目は閲覧・投稿不可を確認                                          | なし                                                                      |
| TST-20 | PASS    | Unit/Server, PG16, Browser E2E, Manual (利用者報告)     | `chat-service-socket.test.ts`, `chat-db.test.ts`, `chat.spec.ts`: 正常退室/切断で解放・再試行入室。利用者手動: 1人退室後に6人目入室成功                                      | なし                                                                      |
| TST-21 | PASS    | Multi-Process (PG16)                                    | `chat-multi-process.test.ts`: worker1 を `SIGKILL` 強制終了→直後は `ROOM_FULL`、DB時刻のリース期限経過後に別プロセスから席回収成功                                           | テストでは `CHAT_TEST_LEASE_TTL_SECONDS=2` を使用。実Neon手動確認は未確認 |
| TST-22 | PASS    | Browser E2E, Manual (利用者報告)                        | `tests/e2e/chat.spec.ts`: 切断中送信停止・自動再送なし、再接続時に自動再入室・履歴復元。利用者手動: 切断・再接続後の履歴復元成功                                             | Vercel Function 強制切断は `TST-33` で別途確認（未確認）                  |
| TST-23 | PASS    | Browser E2E                                             | `tests/e2e/chat.spec.ts`: 25件履歴＋手動再同期重複イベントを decimal BIGINT ID でマージし重複なし・昇順・最大20件維持                                                        | 実Neonでの遅延競合手動確認は未確認                                        |
| TST-24 | PASS    | Browser E2E, Manual (利用者報告)                        | `tests/e2e/chat.spec.ts`: 送信者が ack と `chat:message:new` の双方を受信しても画面表示は1件のみ。利用者手動: 送信者含め1件表示成功                                          | なし                                                                      |
| TST-25 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: DB障害時に `DB_UNAVAILABLE` 拒否、ローカル席管理へのフォールバックなし                                                                        | 実Neon障害系手動確認は未確認                                              |
| TST-26 | PASS    | Multi-Process (PG16 + Adapter), Manual (利用者報告)     | `chat-multi-process.test.ts`: 独立2Nodeプロセス間双方向配信・1投稿1行。利用者手動: ポート3000/3001間で双方向投稿成功（独立再検証なし）                                       | 実Neon Direct接続枠・継続時間上限は `TST-34` で別途確認（未確認）         |
| TST-27 | PASS    | Multi-Process (PG16 + Adapter), Manual (利用者報告)     | `chat-multi-process.test.ts`: 4席状態から2プロセス同時5席目競合→成功1件・`ROOM_FULL` 1件。利用者手動: 両ポート合計5人上限を確認                                              | 実Neonでの同時バリア競合は未確認                                          |
| TST-28 | PASS    | Disposable PostgreSQL 16                                | `chat-db.test.ts`: スロット再取得後の遅延旧token解放は更新0行（新オーナー無傷）、旧token投稿も `NOT_JOINED` 拒否                                                             | なし                                                                      |
| TST-29 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: 入室待機中のソケット切断に対し exact token で補償解放を実行し、スロット回収可能                                                               | なし                                                                      |
| TST-30 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: DB上失効済みの接続中ソケットはDB有効配信対象から除外され、履歴/送信拒否・更新監視ティックで強制切断                                           | なし                                                                      |
| TST-31 | PASS    | Multi-Process (PG16 + Postgres Adapter)                 | `chat-multi-process.test.ts`: `pg_terminate_backend` で `LISTEN` セッション切断→`ADAPTER_UNAVAILABLE` fail-closed（ローカル配信なし）→自動復旧後にプロセス間配信再開         | なし                                                                      |
| TST-32 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: DB commit 後の配信障害で保存行維持・ack `delivery:'unconfirmed'`・ローカルフォールバックなし・`chat:history:sync` で1件回復                   | なし                                                                      |
| TST-33 | BLOCKED | Protected Vercel Preview                                | **未実施（BLOCKED）**: Vercel Preview の認証保護（HTML/WebSocket upgrade）・Function routing・WebSocket接続時間上限の実機確認環境が未提供                                    | 保護済みPreview環境と承認取得後に実施                                     |
| TST-34 | BLOCKED | Neon / Vercel Runtime Review                            | **未実施（BLOCKED）**: コード上は `requirePool()`（`max:2`）と専用 `CHAT_ADAPTER_DATABASE_URL`（`max:3`）を分離済。実Neon Direct接続上限・Vercel maxDurationは未実測         | 実Neon・Vercelプロジェクト設定確認後に実測記録                            |
| TST-35 | PASS    | Unit/Server (静的監査 + ログ検証)                       | `chat-app.test.ts`, `chat-service-socket.test.ts`: ブラウザ資産にDB/秘密情報/`innerHTML`なし、EJS `<%-` なし、固定パラメータ化SQL、ログに投稿本文・ユーザー名なし            | なし                                                                      |
| TST-36 | PASS    | Unit/Server (静的境界監査)                              | `chat-app.test.ts`: 全チャットソース・画面資産に `@google/genai` / `aiService` / `aiV2Service` / `GEMINI_API_KEY` 参照なし                                                   | なし                                                                      |
| TST-37 | PASS    | Unit/Server, Disposable PostgreSQL 16                   | `chat-service-socket.test.ts`, `chat-db.test.ts`: 同一ソケットからの同時重複 `chat:join` は1スロット・同一 `leaseToken` を返却                                               | なし                                                                      |
| TST-38 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: 入室/履歴待機中の切断で ack・room参加を行わず exact token 補償解放を実行                                                                      | なし                                                                      |
| TST-39 | PASS    | Unit/Server, Multi-Process (PG16)                       | `chat-service-socket.test.ts`, `chat-multi-process.test.ts`: Adapter障害中にDB保存された未受信投稿を `chat:history:sync` で1件回復                                           | なし                                                                      |
| TST-40 | PASS    | Unit/Server                                             | `chat-service-socket.test.ts`: 既定値 `CHAT_LEASE_TTL_SECONDS=30`, `CHAT_RENEWAL_INTERVAL_MS=5000`, `CHAT_HISTORY_SYNC_INTERVAL_MS=10000` および決定的更新ティック動作を確認 | 実Neon遅延環境での再評価は手動確認時に実施                                |
