# リアルタイムチャット V2 テスト仕様書・試験結果記録

最終更新: 2026-12-17
対応文書: [`01_requirements.md`](01_requirements.md) / [`02_design.md`](02_design.md) / [`03_implementation_plan.md`](03_implementation_plan.md)

## 1. 現在の状態とサマリー

`feature/chat-v2-implementation` ブランチ上で TASK-CHAT-V2-A〜E の実装およびローカル自動試験（Unit/Server・使い捨て Docker PostgreSQL 16・独立2プロセス実 Postgres Adapter・Playwright Chromium ブラウザ E2E）を完了した。

- **自動試験実施済み（PASS）**: `TST-CHAT-V2-01`〜`40`（各レイヤー証跡を §4・§5 へ記録）
- **未実施（`NOT RUN`）**:
  - `TST-CHAT-V2-41`・`TST-CHAT-V2-42`（保護済み Vercel Preview 実測）
  - Operator Manual (Neon)：実 Neon への DDL 適用・手動確認は制約により未実施
  - モック試験・使い捨て PostgreSQL 16 の合格をもって実 Neon や Vercel Preview の合格とはみなさない。

### 全体自動検証サマリー（2026-12-17 JST、`b6b8a8f` 時点）

| 検証レイヤー                       | コミット  | 実施日時（JST）          | コマンド                                                                                              | 結果                                                                                                    |
| ---------------------------------- | --------- | ------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| 静的検査・型・整形・ビルド         | `b6b8a8f` | 2026-12-17 22:25 (+0900) | `pnpm lint && pnpm typecheck && pnpm format:check && pnpm build && git diff --check`                  | PASS（エラー0件）                                                                                       |
| Unit / Server（全機能＋V2）        | `b6b8a8f` | 2026-12-17 22:25 (+0900) | `pnpm test` (`tsx --test tests/server/**/*.test.ts`)                                                  | PASS（136 / 136：既存118 + V2 18）                                                                      |
| Disposable PostgreSQL 16（V2 DB）  | `b6b8a8f` | 2026-12-17 22:25 (+0900) | `TEST_POSTGRES_URL=<pg16> tsx --test tests/integration/chat-v2-db.test.ts`                            | PASS（6 / 6：DDL・カタログ・5部屋/5席・履歴・再接続・手動終了）                                         |
| Local 2-Process + Postgres Adapter | `b6b8a8f` | 2026-12-17 22:25 (+0900) | `TEST_POSTGRES_URL=<pg16> tsx --test tests/integration/chat-v2-multi-process.test.ts`                 | PASS（3 / 3：2プロセス競合・再接続失効・終了競合・V1停止時Adapter）                                     |
| Local 2-Process（V1 回帰）         | `b6b8a8f` | 2026-12-17 22:25 (+0900) | `TEST_POSTGRES_URL=<pg16> tsx --test tests/integration/chat-multi-process.test.ts`                    | PASS（3 / 3：既存 V1 2プロセス回帰維持）                                                                |
| Browser E2E（Chat V2）             | `b6b8a8f` | 2026-12-17 22:23 (+0900) | `playwright test tests/e2e/chat-v2.spec.ts`                                                           | PASS（5 / 5：作成・分離・XSS・25→20・移動・切断再接続・複製タブ・終了・5席満席）                        |
| Browser E2E（既存回帰）            | `b6b8a8f` | 2026-12-17 22:23 (+0900) | `playwright test tests/e2e/chat.spec.ts home.spec.ts ai-ask.spec.ts ai-history.spec.ts ai-v2.spec.ts` | PASS（59 / 59。注: 実DB依存の `todo.spec.ts`/`todo-v2.spec.ts` はサンドボックス内 Neon 遮断により除外） |
| Operator Manual (Neon)             | -         | -                        | 利用者による検証用 Neon ブランチ手動確認                                                              | **NOT RUN**（実 Neon 操作禁止制約のため未実施）                                                         |
| Protected Vercel Preview           | -         | -                        | Deployment Protection 確認・WebSocket Upgrade・`maxDuration` 実測                                     | **NOT RUN**（Vercel 環境未変更制約のため未実施）                                                        |

## 2. 試験レイヤーの区分

1. **Unit / Server**: 注入 Model / Broadcaster による Node.js Test Runner 検証
2. **Disposable PostgreSQL 16**: 使い捨て Docker PostgreSQL 16（`postgres:16-alpine`）での DDL・カタログ照合・ロック・トランザクション検証（実 Neon へは接続しない）
3. **Local 2-Process + Postgres Adapter**: 独立した2つの Node.js プロセス＋共有使い捨て PostgreSQL 16＋実 `@socket.io/postgres-adapter` 検証
4. **Browser E2E**: Playwright（Chromium）＋実ローカル Socket.IO（`/chat-v2` WebSocket）による複数タブ・複数コンテキスト検証
5. **Operator Manual (Neon)**: 利用者による検証用 Neon ブランチでの手動確認（接続文字列・パスワード・トークン・投稿本文は記録禁止）
6. **Protected Vercel Preview**: 認証保護確認済みの Preview 環境での WebSocket Upgrade・ルーティング・`maxDuration` 切断再接続・Neon Direct 接続数実測

## 3. テスト仕様一覧（TST-CHAT-V2-01〜42）

| TST ID         | 対応 REQ / DES / TASK     | 試験内容・操作                                                                                  | 期待結果・確認場所（画面 / ログ / DB）                                                                                                          | 主な検証レイヤー                  |
| -------------- | ------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| TST-CHAT-V2-01 | 001,017,018 / 001 / A     | `GET /chat/v2/`・`/chat/v2` と静的 ES Module 資産および V2 公開ゲート（既定停止/ローカル許可）  | 停止時 `503`＋Handshake `DEMO_DISABLED`（DB 0回）。有効時 `200` EJS 描画・`/chat_v2/*.js`・`chat-v2.css` 配信                                   | Unit/Server, Browser E2E          |
| TST-CHAT-V2-02 | 001 / 002 / A             | `GET /api/chat/v2/rooms` で0人開催中ルームを含む一覧を取得                                      | 開催中ルームのみ返却（名前・`occupiedSeats`/5・`expiresAt`）。`password` / `passwordHash` を一切含まない                                        | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-03 | 002,019 / 002 / A         | `POST /api/chat/v2/rooms` の維持時間境界（未入力・0・-1・61・1.5・`"10"` vs 整数 1, 60）        | 1 と 60 の整数のみ `201`、その他は `422 VALIDATION_ERROR`（DB 書込 0件）。`expiresAt = createdAt + duration`（DB 時刻）                         | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-04 | 002,019 / 002 / A         | ルーム名・パスワード文字数境界・空白のみ・未許可項目・16 KiB 超過・不正 JSON                    | 上限内受理、境界外/空白/余剰キー `422`、16 KiB 超 `413`、不正 JSON `400`、DB 書込 0件                                                           | Unit/Server                       |
| TST-CHAT-V2-05 | 003 / 002 / A             | ルーム作成直後の作成者状態を確認                                                                | 作成成功 `201` 後も `occupiedSeats = 0`・未入室状態であり、作成者も通常パスワード入室が必要                                                     | Unit/Server, Browser E2E          |
| TST-CHAT-V2-06 | 022 / 003 / A             | 空の使い捨て PG16 へ `060_create_chat_v2_tables.sql` を新規適用および2回再適用                  | 5テーブル＋5ルームスロット・制約・インデックス一致、再適用冪等成功。V1 テーブル不変                                                             | Disposable PG16                   |
| TST-CHAT-V2-07 | 022 / 003 / A             | 同名の不一致テーブル・CHECK 制約・インデックスを事前作成して `060` を実行                       | カタログ照合で例外送出・ロールバック停止。既存オブジェクトを `ALTER`/`DROP` しない                                                              | Disposable PG16                   |
| TST-CHAT-V2-08 | 004 / 004 / A             | 0人開催中ルームを5部屋作成した状態で6部屋目を作成                                               | 5部屋目まで `201`、6部屋目は `409 ROOM_LIMIT_REACHED`（0人でも1部屋カウント）                                                                   | Disposable PG16, Unit/Server      |
| TST-CHAT-V2-09 | 004 / 004 / A             | 単一プロセスで4部屋開催中に2件同時 `POST /api/chat/v2/rooms` を送信                             | `chat_v2_room_slots` 行ロックにより1件のみ `201`、他方は `409 ROOM_LIMIT_REACHED`、DB 開催中5部屋                                               | Disposable PG16                   |
| TST-CHAT-V2-10 | 005 / 004 / A             | ルームの維持時間経過（期限到来）後に一覧取得と新規ルーム作成を実行                              | 終了ルームは一覧から除外され、空いたスロット枠を再利用して新規作成 `201` が成功                                                                 | Disposable PG16                   |
| TST-CHAT-V2-11 | 005 / 004 / A             | 同名ルームの扱い（確定仕様に従い確認）                                                          | UUID で区別し重複作成可・一覧で終了予定時刻/短縮IDにより識別可                                                                                  | Unit/Server, Browser E2E          |
| TST-CHAT-V2-12 | 006 / 005 / B             | 正しいパスワードでの `chat_v2:join` と誤パスワードでの `chat_v2:join`                           | 正解のみ入室成功し `rejoinToken`・履歴返却。誤パスワードは `INVALID_PASSWORD` で席確保・履歴返却なし                                            | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-13 | 006,021 / 005,009 / B     | DB 保存値・HTTP 応答・Socket ack・URL・ログにおけるパスワード秘匿確認                           | DB は `scrypt` ソルト付きハッシュのみ保存、平文パスワードは一覧・URL・ack・ログに一切出現しない                                                 | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-14 | 007 / 005 / B             | 未入室ソケットから `chat_v2:message:send`・`chat_v2:history:sync`・ルーム配信受信を試行         | すべて `NOT_JOINED` 拒否、DB 読書き 0件、他者投稿の `chat_v2:message:new` 未受信                                                                | Unit/Server                       |
| TST-CHAT-V2-15 | 007 / 005 / B             | 誤パスワードを並行5件以上同時送信および5回失敗後の再試行                                        | サーバー取得接続元キー＋事前加算ロックにより並行回避不可、5回超は即 `RATE_LIMITED`（`scrypt` 未実行）                                           | Disposable PG16, Unit/Server      |
| TST-CHAT-V2-16 | 006,019 / 002 / B         | ユーザー名境界（1, 30, 31 絵文字含む・空白のみ・型違い）およびペイロード 16 KiB 超での入室      | 1/30 のみ受理、不正入力は DB・パスワード検証前に `VALIDATION_ERROR` / `PAYLOAD_TOO_LARGE` 拒否                                                  | Unit/Server                       |
| TST-CHAT-V2-17 | 008 / 005 / B             | 同一ルームへ独立5タブ（5ソケット）が入室し、6タブ目が入室を試行                                 | 5タブまで入室成功（`occupiedSeats: 5`）、6タブ目は `ROOM_FULL` で履歴・受信・投稿不可                                                           | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-18 | 008 / 005 / B             | 4席使用中のルームへ2件同時 `chat_v2:join` を送信                                                | `chat_v2_room_seats` 行ロックにより1件のみ成功（計5席）、他方は `ROOM_FULL`                                                                     | Disposable PG16                   |
| TST-CHAT-V2-19 | 009 / 005 / B             | 満席ルームで1タブが明示退出（`chat_v2:leave`）し、待機中の6タブ目が再入室                       | 明示退出で1席解放（`occupiedSeats: 4`）・`sessionStorage` 削除・6タブ目が入室成功                                                               | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-20 | 009 / 005 / B             | 参加済みタブが別ルームへ移動（1タブ1ルーム制約）                                                | 旧ルームの席が解放され、新ルームの1席のみ保持（DB 上で同一ソケットが2ルームに同時在席しない）                                                   | Unit/Server, Browser E2E          |
| TST-CHAT-V2-21 | 008 / 005 / B             | 2つのルームそれぞれで独立に5席ずつ入室（合計10席）                                              | 各ルーム独立して5席まで入室可能、ルーム A の満席がルーム B の入室を阻害しない                                                                   | Disposable PG16                   |
| TST-CHAT-V2-22 | 010 / 006 / C             | 同一ルーム2タブ間の双方向投稿と DB commit 遅延（deferred Promise）確認                          | commit 解決前には ack/配信 0件、commit 後に送信者含む同ルーム有効接続のみ各1件表示、DB 1投稿1行                                                 | Unit/Server, Browser E2E          |
| TST-CHAT-V2-23 | 010 / 006 / C             | ルーム A の投稿がルーム B 参加者へ配信・履歴混入しないこと                                      | ルーム B の画面・`chat_v2:history:sync` にルーム A の投稿が一切出現しない                                                                       | Unit/Server, Browser E2E          |
| TST-CHAT-V2-24 | 010 / 006 / C             | DB INSERT 例外・ロールバック時の挙動                                                            | 送信者へ固定 `DB_UNAVAILABLE`、配信 0件、内部例外・SQL 非露出                                                                                   | Unit/Server                       |
| TST-CHAT-V2-25 | 011 / 006 / C             | 25件投稿済みルーム（同一タイムスタンプ含む）の最新20件履歴取得                                  | `(m.created_at DESC, m.id DESC) LIMIT 20` を昇順返却し、画面に最新20件を古い順で表示                                                            | Disposable PG16, Browser E2E      |
| TST-CHAT-V2-26 | 011,019 / 008 / C         | コメント境界（1, 2000, 2001 絵文字含む・空白のみ・16 KiB 超）および XSS 文字列投稿              | 境界外拒否、`<script>`/`<img onerror>` は `textContent` のみ表示しスクリプト未実行                                                              | Unit/Server, Browser E2E          |
| TST-CHAT-V2-27 | 011 / 008 / C             | ルーム A からルーム B へ移動した直後にルーム A 由来の遅延イベント/履歴応答が到着                | `roomId` および `roomViewToken` 不一致により破棄され、ルーム B 画面へ混入しない                                                                 | Unit/Server, Browser E2E          |
| TST-CHAT-V2-28 | 012 / 005,008 / D         | 参加中タブの通信切断・タブ終了時の席保持と切断中送信不可                                        | 切断・タブ終了後も `occupiedSeats` 維持（席保持）、切断中は送信ボタン無効・自動再送なし、切断中ソケットへ新着未配信                             | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-29 | 013 / 005,008 / D         | 開催中に同タブ有効 `rejoinToken` で再接続および ack 消失後の旧トークン再試行復旧                | 同席再利用・新トークン発行。ack 消失時も30秒以内なら1回限り旧トークンで復旧成功し、`token:ack` 後は旧トークン `INVALID_TOKEN`                   | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-30 | 013 / 005 / D             | `sessionStorage` 複製タブ・同時再接続・旧トークン再送・旧 Socket からの投稿および同ルーム再参加 | 同時再接続は行ロックで直列化、旧 Socket は `chat_v2:session:superseded` で切断・自動再接続停止、世代チャンネル分離で旧資格受信0件               | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-31 | 014,020 / 005,010 / D     | 自然期限到来および講師手動終了（認可あり/なし）後の全操作禁止・全席解放                         | 無認可終了は `401`/`503` 拒否。認可終了または期限到来で全席解放・`chat_v2:room:ended` 通知、以後の再入室/履歴/投稿/新着すべて `ROOM_ENDED` 拒否 | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-32 | 011 / 008 / D             | 履歴応答・ライブ配信・送信 ack に同一 BIGINT ID 投稿が重複到着および反復再接続後の受信          | 10進 BIGINT ID マージにより1件のみ表示、最大20件・昇順維持、リスナー重複なし                                                                    | Unit/Server, Browser E2E          |
| TST-CHAT-V2-33 | 004,015 / 004,007 / E     | 独立2プロセス同時ルーム作成: 4部屋開催中から Process 1 と Process 2 へ同時に部屋作成送信        | 正確に1件のみ `201`、他方は `409 ROOM_LIMIT_REACHED`、共有 DB 開催中5部屋                                                                       | Local 2-Process + PG16            |
| TST-CHAT-V2-34 | 008,015 / 005,007 / E     | 独立2プロセス同時入室: 4席使用中から Process 1 と Process 2 へ同時に `chat_v2:join` 送信        | 正確に1件のみ入室成功、他方は `ROOM_FULL`、共有 DB 有効5席                                                                                      | Local 2-Process + PG16            |
| TST-CHAT-V2-35 | 013,015 / 005,007 / E     | 異プロセス再接続・同席再利用: Process 1 で入室→切断→Process 2 へ `chat_v2:rejoin`               | Process 2 で同一 `seatNo`/`seatId` を再利用、トークン更新、Process 1 側旧 Socket は強制失効、両プロセス間で双方向配信継続                       | Local 2-Process + PG16            |
| TST-CHAT-V2-36 | 010,014,015 / 006 / E     | 終了直前の投稿競合: 期限到来/講師手動終了と投稿が異プロセスから同時到達                         | トランザクション順序に従い終了後なら `ROOM_ENDED` で保存・配信 0件、終了後ソケットへ新着配信されない                                            | Local 2-Process + PG16            |
| TST-CHAT-V2-37 | 015 / 007 / E             | 異プロセス間ルーム分離・旧ルーム遅延配信: 2プロセス間で複数ルーム双方向配信と移動遅延確認       | ルーム間混線 0件、移動前の旧ルームからのクロスプロセス遅延配信が移動先画面に表示されない                                                        | Local 2-Process + PG16            |
| TST-CHAT-V2-38 | 015 / 007 / E             | Adapter `LISTEN` 障害復旧 & V1停止・V2有効時の Adapter 初期化                                   | V1停止(503)・V2有効時でも Adapter 稼働。`LISTEN` 切断時は fail-closed（ローカル配信なし）→ `history:sync` 回復 → 自動復旧                       | Local 2-Process + PG16            |
| TST-CHAT-V2-39 | 018,019,021 / 001,009 / E | 静的セキュリティ・境界監査（`src/apps/chat_v2/`, `public/chat_v2/`, `views/chat_v2/`）          | `innerHTML`/`<%-`/秘密情報/平文パスワードログ/AI・Gemini 参照/`scryptSync` がすべて0件                                                          | Unit/Server (Static)              |
| TST-CHAT-V2-40 | 017 / 001,009 / E         | 既存機能全体回帰: V1 `/chat`（V2 の5部屋に非計上）・TOP・TODO V1/V2・AI V1/V2・404              | V2 で5部屋開催中でも V1 `/chat` が通常動作・履歴保持。既存 118 サーバーテスト・V1 2プロセス回帰および V1/AI/TOP 契約すべて維持                  | Unit/Server, 2-Proc, Browser E2E  |
| TST-CHAT-V2-41 | 016 / 007,009 / E         | 保護済み Vercel Preview 接続・保護確認: 未認証遮断（HTML/API/WS Upgrade）と許可後接続           | 未認証リクエストはすべて Vercel Protection 遮断、認証通過後に `/chat/v2/` 表示・WebSocket 接続・2タブ会話成功、Production 503                   | Protected Vercel Preview          |
| TST-CHAT-V2-42 | 016 / 007 / E             | Vercel Preview `maxDuration` 再接続・Neon Direct 接続実測                                       | Function 切断後の自動再接続で同席再利用・履歴復元成功。実効 runtime/`maxDuration`/Neon Direct 接続数を実測記録                                  | Protected Vercel Preview          |

## 4. 試験結果記録（TST-CHAT-V2-01〜42）

| TST ID         | 状態    | 検証レイヤー                     | コミット  | 実施日時（JST）  | 実測結果・証跡（認証情報・パスワード・トークン・投稿本文なし）                                                        | 修正内容・再検証結果 / 未実施理由                                                                      |
| -------------- | ------- | -------------------------------- | --------- | ---------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| TST-CHAT-V2-01 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | `chat-v2-rooms.test.ts` で既定/Production 503・Preview 2フラグ+Origin 検証・ES Module 全資産200配信確認               | 完了                                                                                                   |
| TST-CHAT-V2-02 | PASS    | Unit/Server, Disposable PG16     | `b6b8a8f` | 2026-12-17 22:25 | `GET /api/chat/v2/rooms` で0人開催中ルーム返却・`password`/`passwordHash` 非含有確認                                  | 完了                                                                                                   |
| TST-CHAT-V2-03 | PASS    | Unit/Server, Disposable PG16     | `b6b8a8f` | 2026-12-17 22:25 | 維持時間 1/60 のみ201、未入力/0/-1/61/1.5/文字列を422・DB 0回。PG16 で `expires_at = created_at + duration` 確認      | TASK-A 初回 PG16 で `$3` 型推論エラー検出し `$3::smallint` / `$3::int` キャスト修正・再検証 PASS       |
| TST-CHAT-V2-04 | PASS    | Unit/Server                      | `b6b8a8f` | 2026-12-17 22:25 | 40絵文字名・8/64文字PW受理、境界外・空白・余剰キー422、16 KiB超413、不正JSON400、非JSON415（DB 0回）                  | 完了                                                                                                   |
| TST-CHAT-V2-05 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | 作成直後 `occupiedSeats=0`・画面状態「未入室」・送信無効を確認                                                        | 完了                                                                                                   |
| TST-CHAT-V2-06 | PASS    | Disposable PG16                  | `b6b8a8f` | 2026-12-17 22:25 | PG16 (`postgres:16-alpine`) で `060` 新規適用・2回再適用冪等成功、5スロット登録、V1 テーブル無変更を確認              | 実 Neon 未適用（手動手順は `sql/README.md` 記載）                                                      |
| TST-CHAT-V2-07 | PASS    | Disposable PG16                  | `b6b8a8f` | 2026-12-17 22:25 | 不一致テーブル型・不一致インデックス方向で例外ロールバック停止、既存オブジェクトの `ALTER`/`DROP` なしを確認          | 完了                                                                                                   |
| TST-CHAT-V2-08 | PASS    | Unit/Server, Disposable PG16     | `b6b8a8f` | 2026-12-17 22:25 | 0人開催中5部屋カウント、6部屋目 `409 ROOM_LIMIT_REACHED` を確認                                                       | 完了                                                                                                   |
| TST-CHAT-V2-09 | PASS    | Disposable PG16                  | `b6b8a8f` | 2026-12-17 22:25 | 4部屋状態からの2件同時作成で厳密に1件成功・1件 `ROOM_LIMIT_REACHED`・DB 5部屋を確認                                   | 2プロセス試験時に `LEFT JOIN FOR UPDATE` の EPQ スナップショット競合を検出し2文分離へ修正・再検証 PASS |
| TST-CHAT-V2-10 | PASS    | Disposable PG16                  | `b6b8a8f` | 2026-12-17 22:25 | 期限切れルームの一覧除外および次作成時のスロット自動回収・再利用を確認                                                | 完了                                                                                                   |
| TST-CHAT-V2-11 | PASS    | Unit/Server                      | `b6b8a8f` | 2026-12-17 22:25 | 同名ルーム重複作成時に別 UUID 発行・一覧で短縮ID末尾4桁と終了予定時刻を併記確認                                       | 完了                                                                                                   |
| TST-CHAT-V2-12 | PASS    | Unit/Server                      | `b6b8a8f` | 2026-12-17 22:25 | 正パスワードのみ入室成功・`rejoinToken` 返却、誤パスワードは `INVALID_PASSWORD` で席確保なし                          | 完了                                                                                                   |
| TST-CHAT-V2-13 | PASS    | Unit/Server                      | `b6b8a8f` | 2026-12-17 22:25 | DB は `scrypt$131072$8$1$...` のみ、HTTP/ack/構造化ログに平文パスワード非露出を確認                                   | 完了                                                                                                   |
| TST-CHAT-V2-14 | PASS    | Unit/Server                      | `b6b8a8f` | 2026-12-17 22:25 | 未入室ソケットの `message:send`・`history:sync` を `NOT_JOINED` 拒否（DB 0回）                                        | 完了                                                                                                   |
| TST-CHAT-V2-15 | PASS    | Unit/Server, Disposable PG16     | `b6b8a8f` | 2026-12-17 22:25 | PG16 並行8件同時予約で5件のみ通過・3件即 `RATE_LIMITED`、6回目以降 `scrypt` 呼び出し0回を確認                         | 完了                                                                                                   |
| TST-CHAT-V2-16 | PASS    | Unit/Server                      | `b6b8a8f` | 2026-12-17 22:25 | 30絵文字受理・31絵文字/空白/型違い拒否（DB・PW検証前）を確認                                                          | 完了                                                                                                   |
| TST-CHAT-V2-17 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | 独立5ソケット/5ブラウザタブ入室、6番目 `ROOM_FULL`・送信無効を確認                                                    | 完了                                                                                                   |
| TST-CHAT-V2-18 | PASS    | Disposable PG16                  | `b6b8a8f` | 2026-12-17 22:25 | 4席使用中からの2件同時入室で厳密に1件成功・1件 `ROOM_FULL`・計5席を確認                                               | 完了                                                                                                   |
| TST-CHAT-V2-19 | PASS    | Unit/Server, PG16, Browser E2E   | `b6b8a8f` | 2026-12-17 22:25 | 明示退出で1席解放・`sessionStorage` 削除・6人目再入室成功を確認                                                       | 完了                                                                                                   |
| TST-CHAT-V2-20 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | 参加済みタブの別ルーム移動で旧席自動解放・新ルーム1席のみ保持（1タブ1ルーム）を確認                                   | 完了                                                                                                   |
| TST-CHAT-V2-21 | PASS    | Disposable PG16                  | `b6b8a8f` | 2026-12-17 22:25 | 2ルーム各5席（合計10席）独立入室を確認                                                                                | 完了                                                                                                   |
| TST-CHAT-V2-22 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | deferred Promise で commit 解決前の ack/配信0件、commit 後の双方向各1件配信を確認                                     | 完了                                                                                                   |
| TST-CHAT-V2-23 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | ルーム A の投稿がルーム B 画面および `history:sync` に一切混入しないことを確認                                        | 完了                                                                                                   |
| TST-CHAT-V2-24 | PASS    | Unit/Server                      | `b6b8a8f` | 2026-12-17 22:25 | DB 例外時に固定 `DB_UNAVAILABLE`、配信0件、内部情報非露出を確認                                                       | 完了                                                                                                   |
| TST-CHAT-V2-25 | PASS    | Disposable PG16, Browser E2E     | `b6b8a8f` | 2026-12-17 22:25 | 同一タイムスタンプ25件から最新20件を BIGINT 昇順取得・画面 oldest-first 表示を確認                                    | 完了                                                                                                   |
| TST-CHAT-V2-26 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | 2000絵文字受理・2001/空白拒否、`<script>`/`<img onerror>` が `textContent` 表示のみで実行0件を確認                    | 完了                                                                                                   |
| TST-CHAT-V2-27 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | `state.js` 直接試験と E2E で移動前ルームからの遅延イベント・応答が `roomViewToken`/`roomId` で破棄されることを確認    | 完了                                                                                                   |
| TST-CHAT-V2-28 | PASS    | Unit/Server, PG16, Browser E2E   | `b6b8a8f` | 2026-12-17 22:25 | 切断後も `occupiedSeats` 保持・送信無効・切断中ソケットへ未配信を確認                                                 | 完了                                                                                                   |
| TST-CHAT-V2-29 | PASS    | Unit/Server, PG16, Browser E2E   | `b6b8a8f` | 2026-12-17 22:25 | 同席再利用・トークンローテート・ack 消失時30秒1回猶予復旧・2回目リプレイおよび `token:ack` 後拒否を確認               | 完了                                                                                                   |
| TST-CHAT-V2-30 | PASS    | Unit/Server, PG16, Browser E2E   | `b6b8a8f` | 2026-12-17 22:25 | `sessionStorage` 複製タブで後着勝利・旧タブ `session:superseded` 受信/切断/自動再接続停止・旧世代送信拒否を確認       | `notifySuperseded` を `target.socketId` 宛てへ強化し同時再接続レースでも確実到達するよう修正           |
| TST-CHAT-V2-31 | PASS    | Unit/Server, PG16, Browser E2E   | `b6b8a8f` | 2026-12-17 22:25 | 管理トークン未設定503・誤トークン401・認可終了200で全席解放・`room:ended` 通知、自然期限含め終了後全操作 `ROOM_ENDED` | 完了                                                                                                   |
| TST-CHAT-V2-32 | PASS    | Unit/Server, Browser E2E         | `b6b8a8f` | 2026-12-17 22:25 | `Number.MAX_SAFE_INTEGER` 超 BIGINT ID マージ重複排除・手動同期・再接続/リロード反復後の単一描画を確認                | 完了                                                                                                   |
| TST-CHAT-V2-33 | PASS    | Local 2-Process + PG16           | `b6b8a8f` | 2026-12-17 22:25 | 独立2プロセスへ同時作成送信し、厳密に1件 `201`・1件 `409 ROOM_LIMIT_REACHED`・DB 5部屋を確認                          | 2プロセス初回で `LEFT JOIN FOR UPDATE` 競合検出→2文分離修正後に再検証 PASS                             |
| TST-CHAT-V2-34 | PASS    | Local 2-Process + PG16           | `b6b8a8f` | 2026-12-17 22:25 | 独立2プロセスへ4席から同時入室送信し、厳密に1件成功・1件 `ROOM_FULL`・DB 5席を確認                                    | 完了                                                                                                   |
| TST-CHAT-V2-35 | PASS    | Local 2-Process + PG16           | `b6b8a8f` | 2026-12-17 22:25 | Process 1→Process 2 再接続で同席再利用・Process 1 旧 Socket 強制失効切断・プロセス間双方向配信継続を確認              | 完了                                                                                                   |
| TST-CHAT-V2-36 | PASS    | Local 2-Process + PG16           | `b6b8a8f` | 2026-12-17 22:25 | Process 2 管理者終了と Process 1 投稿の同時到達で `room:ended` 到達・終了後投稿拒否を確認                             | 2プロセス初回で `REMOTE_LEAVE` 追い越し競合検出→`targetSocketIds` 宛て通知へ修正し再検証 PASS          |
| TST-CHAT-V2-37 | PASS    | Local 2-Process + PG16           | `b6b8a8f` | 2026-12-17 22:25 | 2プロセス間複数ルーム配信で別ルーム混線0件を確認                                                                      | 完了                                                                                                   |
| TST-CHAT-V2-38 | PASS    | Local 2-Process + PG16           | `b6b8a8f` | 2026-12-17 22:25 | V1停止(503)・V2有効時に Postgres Adapter 稼働、`LISTEN` 切断時 fail-closed→自動復旧→`history:sync` 回復を確認         | `httpServer.ts` の Adapter 初期化条件を `(isV1 && !v1Injected) \|\| (isV2 && !v2Injected)` へ厳密化    |
| TST-CHAT-V2-39 | PASS    | Unit/Server (Static)             | `b6b8a8f` | 2026-12-17 22:25 | V2 全ファイル・`httpServer.ts` で AI/Gemini・`scryptSync`・`innerHTML`・`<%-`・秘密情報参照が0件を確認                | 完了                                                                                                   |
| TST-CHAT-V2-40 | PASS    | Unit/Server, 2-Proc, Browser E2E | `b6b8a8f` | 2026-12-17 22:25 | V2 5部屋満杯状態でも V1 `/chat` 通常稼働、既存118単体＋V1 2プロセス3件＋既存 E2E 59件全 PASS、V1 ファイル差分0件      | 注: `todo.spec.ts`/`todo-v2.spec.ts` は実 Neon DB 接続要のためサンドボックス外手動確認対象             |
| TST-CHAT-V2-41 | NOT RUN | Protected Vercel Preview         | -         | -                | 未実施                                                                                                                | 保護済み Vercel Preview 設定・確認前のため未実施（利用者検証待ち）                                     |
| TST-CHAT-V2-42 | NOT RUN | Protected Vercel Preview         | -         | -                | 未実施                                                                                                                | 保護済み Vercel Preview 設定・確認前のため未実施（利用者検証待ち）                                     |

## 5. 主要証跡詳細

```text
TST-ID: TST-CHAT-V2-01..40 (Unit/Server + Static Security Audit)
State: PASS
Layer: unit
Commit: b6b8a8f
Date/time (JST): 2026-12-17 22:25 (+0900)
Command or exact steps: pnpm lint && pnpm typecheck && pnpm format:check && pnpm test && pnpm build && git diff --check
Test count / pass / fail: 136 / 136 / 0
Observed behavior: All existing 118 tests (TOP, TODO V1/V2, AI V1/V2, Chat V1) and 18 new Chat V2 tests passed with zero lint/type/format/build errors.
DB target (kind and branch/database label only; never URL/credentials): N/A (in-memory DI models)
Limitations / next action: Real Neon and Protected Vercel Preview remain NOT RUN.

TST-ID: TST-CHAT-V2-06..10, 15, 18, 19, 21, 25, 28..31 (Disposable PG16 DDL & Transactions)
State: PASS
Layer: disposable PostgreSQL
Commit: b6b8a8f
Date/time (JST): 2026-12-17 22:25 (+0900)
Command or exact steps: docker run postgres:16-alpine (disposable) -> TEST_POSTGRES_URL=<disposable-pg16> ./node_modules/.bin/tsx --test tests/integration/chat-v2-db.test.ts
Test count / pass / fail: 6 / 6 / 0
Observed behavior: 060 DDL applied cleanly alongside V1 050, idempotent re-apply passed, mismatched table/index rolled back without ALTER/DROP, 5-room/5-seat concurrent locks, atomic auth rate-limit pre-reservation, 25->20 identical-timestamp BIGINT ordering, persistent seat + 1-time grace rotation + manual end all passed. Disposable container stopped and removed.
DB target (kind and branch/database label only; never URL/credentials): Disposable Docker postgres:16-alpine (temporary random DBs dropped per test)
Limitations / next action: Does not substitute for manual DDL verification on Neon.

TST-ID: TST-CHAT-V2-33..38, 40 (Independent 2-Process + Real Postgres Adapter)
State: PASS
Layer: multi-process
Commit: b6b8a8f
Date/time (JST): 2026-12-17 22:25 (+0900)
Command or exact steps: TEST_POSTGRES_URL=<disposable-pg16> ./node_modules/.bin/tsx --test tests/integration/chat-v2-multi-process.test.ts tests/integration/chat-multi-process.test.ts
Test count / pass / fail: 6 / 6 / 0 (V2: 3/3, V1 regression: 3/3)
Observed behavior: Verified V1-disabled + V2-enabled Postgres Adapter startup, cross-process 5-room and 5-seat race atomicity, cross-process reconnect same-seat reuse + old-process socket superseding, concurrent admin end vs message send, room isolation, LISTEN outage fail-closed + auto-recovery, and V1 coexistence with 5 full V2 rooms.
DB target (kind and branch/database label only; never URL/credentials): Disposable Docker postgres:16-alpine
Limitations / next action: Protected Vercel Preview multi-instance behavior (TST-CHAT-V2-41/42) remains NOT RUN.

TST-ID: TST-CHAT-V2-01, 05, 17, 19, 20, 22, 23, 25..32, 40 (Playwright Browser E2E)
State: PASS
Layer: browser E2E
Commit: b6b8a8f
Date/time (JST): 2026-12-17 22:23 (+0900)
Command or exact steps: ./node_modules/.bin/playwright test tests/e2e/chat-v2.spec.ts tests/e2e/chat.spec.ts tests/e2e/home.spec.ts tests/e2e/ai-ask.spec.ts tests/e2e/ai-history.spec.ts tests/e2e/ai-v2.spec.ts
Test count / pass / fail: 64 / 64 / 0 (Chat V2: 5/5, Chat V1: 4/4, Home/AI V1/AI V2: 55/55)
Observed behavior: Verified UI room creation (no auto-join), Room A/B isolation, XSS plain-text rendering, 25->20 history & dedup, room switch delayed-event rejection, transport drop & tab reload same-seat reuse, duplicated sessionStorage superseding without reconnect loop, admin manual end, and 5-tab full / 6th rejected / leave recovery.
DB target (kind and branch/database label only; never URL/credentials): In-memory DI server bound to ephemeral 127.0.0.1 port
Limitations / next action: Real Neon browser manual check and Protected Vercel Preview (TST-CHAT-V2-41/42) remain NOT RUN.
```
