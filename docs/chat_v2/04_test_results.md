# リアルタイムチャット V2 テスト仕様書・試験結果記録テンプレート

最終更新: 2026-12-16
対応文書: [`01_requirements.md`](01_requirements.md) / [`02_design.md`](02_design.md) / [`03_implementation_plan.md`](03_implementation_plan.md)

## 1. 現在の状態とベースライン記録

現在は **要件定義・設計フェーズ（`feature/chat-v2-docs`）** であり、V2 の実装コード・DDL・テストコードは未作成である。よって **TST-CHAT-V2-01〜42 はすべて `NOT RUN`** とし、未実施の試験を合格扱いしない。

### 設計着手前の既存機能ベースライン回帰確認（V2 試験の合格ではない）

| 項目                 | 実施日時（JST）          | コミット / ブランチ                | コマンド                                                         | 結果                                   |
| -------------------- | ------------------------ | ---------------------------------- | ---------------------------------------------------------------- | -------------------------------------- |
| 既存静的検査・ビルド | 2026-12-16 15:39 (+0900) | `2d1ae51` (`feature/chat-v2-docs`) | `pnpm typecheck && pnpm lint && pnpm format:check && pnpm build` | PASS（エラー0件）                      |
| 既存サーバー回帰     | 2026-12-16 15:39 (+0900) | `2d1ae51` (`feature/chat-v2-docs`) | `pnpm test` (`tsx --test tests/server/**/*.test.ts`)             | PASS（118 / 118：TOP/TODO/AI/Chat V1） |

## 2. 試験レイヤーの区分

今後の実装フェーズでは、以下の6レイヤーを必ず区別して証跡を記録する。モック試験や使い捨て PostgreSQL の成功をもって実 Neon・Vercel Preview の成功とはみなさない。

1. **Unit / Server**: 注入 Model / Broadcaster による Node.js Test Runner 検証
2. **Disposable PostgreSQL 16**: 使い捨て Docker PostgreSQL 16 での DDL・カタログ照合・ロック・トランザクション検証（実 Neon へは接続しない）
3. **Local 2-Process + Postgres Adapter**: 独立した2つの Node.js プロセス＋共有使い捨て PostgreSQL 16＋実 `@socket.io/postgres-adapter` 検証
4. **Browser E2E**: Playwright（Chromium）＋実ローカル Socket.IO（`/chat-v2` WebSocket）による複数タブ・複数コンテキスト検証
5. **Operator Manual (Neon)**: 利用者による検証用 Neon ブランチでの手動確認（接続文字列・パスワード・トークン・投稿本文は記録禁止）
6. **Protected Vercel Preview**: 認証保護確認済みの Preview 環境での WebSocket Upgrade・ルーティング・`maxDuration` 切断再接続・Neon Direct 接続数実測

## 3. テスト仕様一覧（TST-CHAT-V2-01〜42）

| TST ID         | 対応 REQ / DES / TASK     | 試験内容・操作                                                                                 | 期待結果・確認場所（画面 / ログ / DB）                                                                                                           | 主な検証レイヤー                  |
| -------------- | ------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| TST-CHAT-V2-01 | 001,017,018 / 001 / A     | `GET /chat/v2/`・`/chat/v2` と静的 ES Module 資産および V2 公開ゲート（既定停止/ローカル許可） | 停止時 `503`＋Handshake `DEMO_DISABLED`（DB 0回）。有効時 `200` EJS 描画・`/chat_v2/*.js`・`chat-v2.css` 配信                                    | Unit/Server, Browser E2E          |
| TST-CHAT-V2-02 | 001 / 002 / A             | `GET /api/chat/v2/rooms` で0人開催中ルームを含む一覧を取得                                     | 開催中ルームのみ返却（名前・`occupiedSeats`/5・`expiresAt`）。`password` / `passwordHash` を一切含まない                                         | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-03 | 002,019 / 002 / A         | `POST /api/chat/v2/rooms` の維持時間境界（未入力・0・-1・61・1.5・`"10"` vs 整数 1, 60）       | 1 と 60 の整数のみ `201`、その他は `422 VALIDATION_ERROR`（DB 書込 0件）。`expiresAt = createdAt + duration`（DB 時刻）                          | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-04 | 002,019 / 002 / A         | ルーム名・パスワード文字数境界・空白のみ・未許可項目・16 KiB 超過・不正 JSON                   | 上限内受理、境界外/空白/余剰キー `422`、16 KiB 超 `413`、不正 JSON `400`、DB 書込 0件                                                            | Unit/Server                       |
| TST-CHAT-V2-05 | 003 / 002 / A             | ルーム作成直後の作成者状態を確認                                                               | 作成成功 `201` 後も `occupiedSeats = 0`・未入室状態であり、作成者も通常パスワード入室が必要                                                      | Unit/Server, Browser E2E          |
| TST-CHAT-V2-06 | 022 / 003 / A             | 空の使い捨て PG16 へ `060_create_chat_v2_tables.sql` を新規適用および2回再適用                 | 5テーブル＋5ルームスロット・制約・インデックス一致、再適用冪等成功。V1 テーブル不変                                                              | Disposable PG16                   |
| TST-CHAT-V2-07 | 022 / 003 / A             | 同名の不一致テーブル・CHECK 制約・インデックスを事前作成して `060` を実行                      | カタログ照合で例外送出・ロールバック停止。既存オブジェクトを `ALTER`/`DROP` しない                                                               | Disposable PG16                   |
| TST-CHAT-V2-08 | 004 / 004 / A             | 0人開催中ルームを5部屋作成した状態で6部屋目を作成                                              | 5部屋目まで `201`、6部屋目は `409 ROOM_LIMIT_REACHED`（0人でも1部屋カウント）                                                                    | Disposable PG16, Unit/Server      |
| TST-CHAT-V2-09 | 004 / 004 / A             | 単一プロセスで4部屋開催中に2件同時 `POST /api/chat/v2/rooms` を送信                            | `chat_v2_room_slots` 行ロックにより1件のみ `201`、他方は `409 ROOM_LIMIT_REACHED`、DB 開催中5部屋                                                | Disposable PG16                   |
| TST-CHAT-V2-10 | 005 / 004 / A             | ルームの維持時間経過（期限到来）後に一覧取得と新規ルーム作成を実行                             | 終了ルームは一覧から除外され、空いたスロット枠を再利用して新規作成 `201` が成功                                                                  | Disposable PG16                   |
| TST-CHAT-V2-11 | 005 / 004 / A             | 同名ルームの扱い（設計確定案に従い確認）                                                       | 確定仕様通り（推奨案: UUID で区別し重複作成可・一覧で終了予定時刻/短縮IDにより識別可）                                                           | Unit/Server, Browser E2E          |
| TST-CHAT-V2-12 | 006 / 005 / B             | 正しいパスワードでの `chat_v2:join` と誤パスワードでの `chat_v2:join`                          | 正解のみ入室成功し `rejoinToken`・履歴返却。誤パスワードは `INVALID_PASSWORD` で席確保・履歴返却なし                                             | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-13 | 006,021 / 005,009 / B     | DB 保存値・HTTP 応答・Socket ack・URL・ログにおけるパスワード秘匿確認                          | DB は `scrypt` ソルト付きハッシュのみ保存、平文パスワードは一覧・URL・ack・ログに一切出現しない                                                  | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-14 | 007 / 005 / B             | 未入室ソケットから `chat_v2:message:send`・`chat_v2:history:sync`・ルーム配信受信を試行        | すべて `NOT_JOINED` 拒否、DB 読書き 0件、他者投稿の `chat_v2:message:new` 未受信                                                                 | Unit/Server                       |
| TST-CHAT-V2-15 | 007 / 005 / B             | 誤パスワードを規定回数（推奨: 5回）連続送信後に再試行                                          | `chat_v2_auth_attempts` により `RATE_LIMITED` で一時拒否（複数インスタンス間で共有）                                                             | Disposable PG16, Unit/Server      |
| TST-CHAT-V2-16 | 006,019 / 002 / B         | ユーザー名境界（1, 30, 31 絵文字含む・空白のみ・型違い）およびペイロード 16 KiB 超での入室     | 1/30 のみ受理、不正入力は DB・パスワード検証前に `VALIDATION_ERROR` / `PAYLOAD_TOO_LARGE` 拒否                                                   | Unit/Server                       |
| TST-CHAT-V2-17 | 008 / 005 / B             | 同一ルームへ独立5タブ（5ソケット）が入室し、6タブ目が入室を試行                                | 5タブまで入室成功（`occupiedSeats: 5`）、6タブ目は `ROOM_FULL` で履歴・受信・投稿不可                                                            | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-18 | 008 / 005 / B             | 4席使用中のルームへ2件同時 `chat_v2:join` を送信                                               | `chat_v2_room_seats` 行ロックにより1件のみ成功（計5席）、他方は `ROOM_FULL`                                                                      | Disposable PG16                   |
| TST-CHAT-V2-19 | 009 / 005 / B             | 満席ルームで1タブが明示退出（`chat_v2:leave`）し、待機中の6タブ目が再入室                      | 明示退出で1席解放（`occupiedSeats: 4`）・`sessionStorage` 削除・6タブ目が入室成功                                                                | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-20 | 009 / 005 / B             | 参加済みタブが別ルームへ移動（1タブ1ルーム制約）                                               | 旧ルームの席が解放され、新ルームの1席のみ保持（DB 上で同一ソケットが2ルームに同時在席しない）                                                    | Unit/Server, Browser E2E          |
| TST-CHAT-V2-21 | 008 / 005 / B             | 2つのルームそれぞれで独立に5席ずつ入室（合計10席）                                             | 各ルーム独立して5席まで入室可能、ルーム A の満席がルーム B の入室を阻害しない                                                                    | Disposable PG16                   |
| TST-CHAT-V2-22 | 010 / 006 / C             | 同一ルーム2タブ間の双方向投稿と DB commit 遅延（deferred Promise）確認                         | commit 解決前には ack/配信 0件、commit 後に送信者含む同ルーム有効接続のみ各1件表示、DB 1投稿1行                                                  | Unit/Server, Browser E2E          |
| TST-CHAT-V2-23 | 010 / 006 / C             | ルーム A の投稿がルーム B 参加者へ配信・履歴混入しないこと                                     | ルーム B の画面・`chat_v2:history:sync` にルーム A の投稿が一切出現しない                                                                        | Unit/Server, Browser E2E          |
| TST-CHAT-V2-24 | 010 / 006 / C             | DB INSERT 例外・ロールバック時の挙動                                                           | 送信者へ固定 `DB_UNAVAILABLE`、配信 0件、内部例外・SQL 非露出                                                                                    | Unit/Server                       |
| TST-CHAT-V2-25 | 011 / 006 / C             | 25件投稿済みルーム（同一タイムスタンプ含む）の最新20件履歴取得                                 | `(m.created_at DESC, m.id DESC) LIMIT 20` を昇順返却し、画面に最新20件を古い順で表示                                                             | Disposable PG16, Browser E2E      |
| TST-CHAT-V2-26 | 011,019 / 008 / C         | コメント境界（1, 2000, 2001 絵文字含む・空白のみ・16 KiB 超）および XSS 文字列投稿             | 境界外拒否、`<script>`/`<img onerror>` は `textContent` のみ表示しスクリプト未実行                                                               | Unit/Server, Browser E2E          |
| TST-CHAT-V2-27 | 011 / 008 / C             | ルーム A からルーム B へ移動した直後にルーム A 由来の遅延イベント/履歴応答が到着               | `roomId` および `roomViewToken` 不一致により破棄され、ルーム B 画面へ混入しない                                                                  | Unit/Server, Browser E2E          |
| TST-CHAT-V2-28 | 012 / 005,008 / D         | 参加中タブの通信切断・タブ終了時の席保持と切断中送信不可                                       | 切断・タブ終了後も `occupiedSeats` 維持（席保持）、切断中は送信ボタン無効・自動再送なし、切断中ソケットへ新着未配信                              | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-29 | 013 / 005,008 / D         | 開催中に同タブ有効 `rejoinToken` で再接続（リロード/オフライン復帰）                           | 新規席を消費せず同一 `seatNo`/`seatId` を再利用、トークンが新値へローテート、切断中投稿を含む最新20件を重複なく復元                              | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-30 | 013 / 005 / D             | 再入室トークンの盗用・重複利用・旧トークン再送・旧 Socket からの投稿                           | 2番目再接続でトークン更新＋旧 Socket へ `chat_v2:session:superseded` 通知・強制切断。旧トークンは `INVALID_TOKEN`、旧 Socket 投稿は `NOT_JOINED` | Unit/Server, Disposable PG16      |
| TST-CHAT-V2-31 | 014,020 / 005,010 / D     | 自然期限到来および講師手動終了（認可あり/なし）後の全操作禁止・全席解放                        | 無認可終了は `401`/`503` 拒否。認可終了または期限到来で全席解放・`chat_v2:room:ended` 通知、以後の再入室/履歴/投稿/新着すべて `ROOM_ENDED` 拒否  | Unit/Server, Disposable PG16, E2E |
| TST-CHAT-V2-32 | 011 / 008 / D             | 履歴応答・ライブ配信・送信 ack に同一 BIGINT ID 投稿が重複到着および反復再接続後の受信         | 10進 BIGINT ID マージにより1件のみ表示、最大20件・昇順維持、リスナー重複なし                                                                     | Browser E2E                       |
| TST-CHAT-V2-33 | 004,015 / 004,007 / E     | **独立2プロセス同時ルーム作成**: 4部屋開催中から Process 1 と Process 2 へ同時に部屋作成送信   | 正確に1件のみ `201`、他方は `409 ROOM_LIMIT_REACHED`、共有 DB 開催中5部屋                                                                        | Local 2-Process + PG16            |
| TST-CHAT-V2-34 | 008,015 / 005,007 / E     | **独立2プロセス同時入室**: 4席使用中から Process 1 と Process 2 へ同時に `chat_v2:join` 送信   | 正確に1件のみ入室成功、他方は `ROOM_FULL`、共有 DB 有効5席                                                                                       | Local 2-Process + PG16            |
| TST-CHAT-V2-35 | 013,015 / 005,007 / E     | **異プロセス再接続・同席再利用**: Process 1 で入室→切断→Process 2 へ `chat_v2:rejoin`          | Process 2 で同一 `seatNo`/`seatId` を再利用、トークン更新、Process 1 側旧 Socket は強制失効、両プロセス間で双方向配信継続                        | Local 2-Process + PG16            |
| TST-CHAT-V2-36 | 010,014,015 / 006 / E     | **終了直前の投稿競合**: 期限到来/講師手動終了と投稿が異プロセスから同時到達                    | トランザクション順序に従い終了後なら `ROOM_ENDED` で保存・配信 0件、終了後ソケットへ新着配信されない                                             | Local 2-Process + PG16            |
| TST-CHAT-V2-37 | 015 / 007 / E             | **異プロセス間ルーム分離・旧ルーム遅延配信**: 2プロセス間で複数ルーム双方向配信と移動遅延確認  | ルーム間混線 0件、移動前の旧ルームからのクロスプロセス遅延配信が移動先画面に表示されない                                                         | Local 2-Process + PG16            |
| TST-CHAT-V2-38 | 015 / 007 / E             | **Adapter `LISTEN` 障害と復旧**: `pg_terminate_backend` で Adapter 切断→復旧                   | ローカル限定フォールバック禁止（`ADAPTER_UNAVAILABLE` / `delivery:'unconfirmed'`）、`history:sync` で回復、自動再接続後に配信再開                | Local 2-Process + PG16            |
| TST-CHAT-V2-39 | 018,019,021 / 001,009 / E | 静的セキュリティ・境界監査（`src/apps/chat_v2/`, `public/chat_v2/`, `views/chat_v2/`）         | `innerHTML`/`<%-`/秘密情報/平文パスワードログ/AI・Gemini 参照（`@google/genai`, `aiService`, `aiV2Service`）がすべて0件                          | Unit/Server (Static)              |
| TST-CHAT-V2-40 | 017 / 001,009 / E         | **既存機能全体回帰**: V1 `/chat`（V2 の5部屋に非計上）・TOP・TODO V1/V2・AI V1/V2・404         | V2 で5部屋開催中でも V1 `/chat` が通常動作・履歴保持。既存 118 サーバーテストおよび V1/AI/TOP 契約すべて維持                                     | Unit/Server, Browser E2E          |
| TST-CHAT-V2-41 | 016 / 007,009 / E         | **保護済み Vercel Preview 接続・保護確認**: 未認証遮断（HTML/API/WS Upgrade）と許可後接続      | 未認証リクエストはすべて Vercel Protection 遮断、認証通過後に `/chat/v2/` 表示・WebSocket 接続・2タブ会話成功、Production 503                    | Protected Vercel Preview          |
| TST-CHAT-V2-42 | 016 / 007 / E             | **Vercel Preview `maxDuration` 再接続・Neon Direct 接続実測**                                  | Function 切断後の自動再接続で同席再利用・履歴復元成功。実効 runtime/`maxDuration`/Neon Direct 接続数を実測記録                                   | Protected Vercel Preview          |

## 4. 試験結果記録テンプレート（実装着手前: 全件 `NOT RUN`）

| TST ID         | 状態    | 検証レイヤー | コミット | 実施日時（JST） | 実測結果・証跡（認証情報・パスワード・トークン・投稿本文なし） | 未実施理由 / 修正内容・再検証結果               |
| -------------- | ------- | ------------ | -------- | --------------- | -------------------------------------------------------------- | ----------------------------------------------- |
| TST-CHAT-V2-01 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-02 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-03 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-04 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-05 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-06 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-07 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-08 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-09 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-10 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-11 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-12 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-13 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-14 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-15 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-16 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-17 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-18 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-19 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-20 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-21 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-22 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-23 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-24 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-25 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-26 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-27 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-28 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-29 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-30 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-31 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-32 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-33 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-34 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-35 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-36 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-37 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-38 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-39 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-40 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前                        |
| TST-CHAT-V2-41 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前（保護済みPreview必要） |
| TST-CHAT-V2-42 | NOT RUN | -            | -        | -               |                                                                | 文書フェーズのため実装前（保護済みPreview必要） |

## 5. 個別証跡記録フォーマット（実装後に追記）

```text
TST-ID: TST-CHAT-V2-xx
State: PASS / FAIL / BLOCKED / NOT RUN
Layer: unit / disposable PostgreSQL / multi-process / browser E2E / Neon manual / Protected Vercel Preview
Commit:
Date/time (JST):
Command or exact steps:
Test count / pass / fail:
Observed behavior:
DB target (kind and branch/database label only; never URL/credentials):
Limitations / next action:
```
