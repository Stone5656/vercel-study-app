# vercel-study-app

Express、TypeScript、EJSを使用したWebアプリケーションです。

## TODO アプリ V1 / V2

V1 と V2 は API・画面・DB テーブルを分離しています。V1 は `/todo` と `/api/v1/todos`、`todo_tasks` を使い、V2 は `/todo-v2` と `/api/v2/todos`、`v2_todo_tasks` を使います。V2 は優先度（low / normal / high）と完了状態・優先度の絞り込みに対応します。V1 のデータを V2 へ移行しません。

## Neon PostgreSQL

PostgreSQL 接続には `pg` の共有 Pool を使い、接続文字列は環境変数 `DATABASE_URL` から読み込みます。ローカルでは `dotenv/config` が `.env` を読み込みます。`.env` は Git にコミットしないでください。Vercel では Preview / Production の各環境に `DATABASE_URL` を登録します。

- `/api/db-check`: `SELECT 1` を実行して DB 接続を確認します。接続できない場合は HTTP 503 を返します。
- `/db-sample`: `products` を ID 順に読み込み、商品一覧を表示します。DB を利用できない場合は HTTP 503 を返します。
- `sql/000_check_connection.sql`: Neon SQL Editor で接続先と SQL 実行可否を読み取り専用で確認します。
- `sql/010_setup_sample_products.sql`: 演習用テーブルとサンプル商品を作成します。初回実行前に Neon SQL Editor で対象ブランチ・DB と既存テーブルを確認してください。

SQL ファイルをリポジトリに保存しただけでは Neon 上で実行されません。対象 Neon ブランチとデータベースを選んで Neon Console の SQL Editor で実行します。実行順序と記録は [`sql/README.md`](sql/README.md) を参照してください。

### ローカルでの DB 確認

1. `.env` に `DATABASE_URL` を設定します（値は共有・コミットしないでください）。
2. `pnpm install --frozen-lockfile` を実行します。
3. `pnpm dev` を起動し、`http://localhost:3000/`、`http://localhost:3000/api/db-check`、`http://localhost:3000/db-sample` を確認します。
4. 本番ビルドの確認には `pnpm build`、続けて `pnpm start` を使います。

Preview と Production は別々の Vercel デプロイ環境で、環境変数もそれぞれ設定されます。どのデータベースの実体を見るかは、各環境に登録した `DATABASE_URL` が決めます。この授業設定では両環境が同じ Neon ブランチ・データベースを参照しますが、Vercel の環境変数設定が異なればデータも異なります。

## Dev Containerで開発する

1. VS Codeでこのリポジトリを開きます。
2. **Dev Containers: Reopen in Container** を実行します。
3. コンテナの作成完了後、`pnpm dev` を実行します。
4. `http://localhost:3000` を開きます。

ホストOSへNode.js、pnpm、Chromiumを別途インストールする必要はありません。

## コマンド

- `pnpm dev`: 開発サーバーを起動します。
- `pnpm lint`: TypeScriptをESLintで検査します。
- `pnpm typecheck`: TypeScriptの型を検査します。
- `pnpm format`: Prettierでファイルを整形します。
- `pnpm format:check`: Prettierによる整形状態を検査します。
- `pnpm test`: Supertestを使ったサーバーテストを実行します。
- `pnpm test:e2e`: Chromiumを使ったPlaywright E2Eテストを実行します。
- `pnpm build`: TypeScriptを`dist/`へコンパイルします。

## AI質問機能のローカル実行

`/ai/`では単発の質問をGeminiへ送り、質問・回答をNeonの`ai_qa_logs`へ保存し、最新20件の履歴を表示します。APIキーはサーバー環境変数だけで扱います。

必要な環境変数名は`AI_DEMO_ENABLED`、`AI_MOCK_ENABLED`、`GEMINI_API_KEY`、`GEMINI_MODEL`、`DATABASE_URL`です。値をGitやブラウザへ含めないでください。

- ローカル模擬回答: `AI_DEMO_ENABLED=true`、`AI_MOCK_ENABLED=true`を設定し、`VERCEL_ENV`は設定しないでください。`AI_MOCK_ENABLED=true`が模擬するのはGeminiへの通信だけです。質問・回答の保存には引き続き`DATABASE_URL`、接続可能なNeon PostgreSQL、`ai_qa_logs`テーブルとINSERT権限が必要です。DB未設定またはDDL未適用の場合、質問送信は保存成功（HTTP 201）になりません。DDLにはCHECK式、PK列、indexの定義、`created_at` defaultの不一致を検出するcatalog照合を追加しました。実Neon上の定義がこのDDLと一致することは、この作業では再照合していません。レビュー・承認前にDDLを実DBへ適用しないでください。
- ローカルGemini: `AI_DEMO_ENABLED=true`、`AI_MOCK_ENABLED=false`、`GEMINI_API_KEY`、`GEMINI_MODEL=gemini-3.5-flash-lite`、`DATABASE_URL`を設定してください。実リクエストはAPI利用料・DB書き込みを伴います。承認済みDDLの適用後に、手動で少数回だけ実施してください。

設定後に`pnpm dev`を起動します。自動検証は`pnpm lint`、`pnpm typecheck`、`pnpm format:check`、`pnpm test`、`pnpm build`と、AI UIのPlaywrightテストで行います（下のコマンド一覧を参照）。

Gemini設定がない状態でもアプリと既存TODOは起動しますが、AI APIは安全なエラーを返します。ProductionではAI APIは常に停止します。実Neon保存の確認には、承認済みのAI履歴DDLを対象DBへ適用済みである必要があります。

2026-11-25、利用者から「ローカルで実Gemini APIに接続し、Express経由で回答を取得し、Neonを使ったAI質問アプリの動作確認を完了した」と報告を受けました。これは利用者による手動確認であり、自動テストやVercel環境の検証とは区別します。このセッションでは実Gemini/Neon接続を再実施していません。確認内容と未確認事項は[`docs/ai/test-results.md`](docs/ai/test-results.md)を参照してください。

### Vercel Preview運用

2026-11-18の匿名GETでは、確認できたPreviewデプロイURLの`/`、`/ai/`、`/api/ai/history`がVercel SSOへリダイレクトされました。これはそのデプロイと経路での保護確認です。Dashboard上の保護方式、例外URL、canonical Preview aliasの設定は確認できていません。これらをVercel Dashboardで確認するまでPreviewの`AI_DEMO_ENABLED`をtrueにしないでください。

確認手順: Vercel Dashboardで`vercel-study-app`を開き、**Settings > Deployment Protection**でPreviewの保護方式・対象範囲・例外を確認し、**Settings > Environment Variables**で各変数のEnvironment/Preview branch scopeを確認します。Previewだけで必要な`AI_DEMO_ENABLED=true`、`AI_MOCK_ENABLED=false`、Gemini key/model、`DATABASE_URL`は、アクセス保護とDB分離を確認した後に適用します。秘密値自体を画面共有や資料に記録しないでください。

FunctionのNode.js runtime、Fluid Compute、Functionの実効`maxDuration`はVercel Dashboardを確認できず未確認です。**Settings > Build and Deployment > Node.js Version**でruntimeを、Projectの**Functions Settings > Fluid Compute**でFluid Computeを、Function詳細で実効durationを確認してください。Gemini SDKのHTTP timeoutは30秒で、DB保存と応答に別途時間が必要です。Functionの実効上限が不明の間、30秒処理が収まると判断しないでください。`vercel.json`は追加していません。

## AI会話アプリ V2（ローカル開発専用）

`/ai/v2/`では話題ごとの会話を作成・切替し、選択中の会話の最新20ターンを表示できます。追加質問には同一会話の保存済み最新5ターンをGeminiへ渡します。会話/ターンはV1の`ai_qa_logs`とTODO表を変更せず、V2専用`ai_v2_conversations` / `ai_v2_turns`へ保存します。

V2 APIは認証を実装していないため、`NODE_ENV=development`、`AI_V2_DEMO_ENABLED=true`、`VERCEL_ENV`未設定のすべてが揃ったローカル環境だけで有効です。Preview、Production、`NODE_ENV`不明/productionなどでは、flagに関係なくAPIは503 `DEMO_DISABLED`で停止します。V2は模擬Geminiを使わず、質問には実GeminiとDBが必要です。AI V1の`AI_DEMO_ENABLED` / `AI_MOCK_ENABLED`とは別設定です。

ローカル起動前に、`.env`等のGit管理外の環境へ`DATABASE_URL`、`GEMINI_API_KEY`、`GEMINI_MODEL`、`AI_V2_DEMO_ENABLED=true`を設定してください。シェルの`NODE_ENV=development`を明示し、`VERCEL_ENV`が存在しないことを確認してから`pnpm dev`を起動し、`http://localhost:3000/ai/v2/`を開きます。秘密値をコマンド履歴、画面共有、ログ、Gitへ出さないでください。キーやDB設定がない場合もアプリ/TODOは起動しますが、V2 APIはAIまたはDBエラーになります。

### V2 DDLの確認・適用

`sql/ai/040_create_ai_v2_tables.sql`は使い捨てPostgreSQL 16で新規作成・再実行・定義不一致時の停止を確認済みです。利用者報告ではNeonの`production` / `neondb`へDDLを適用し、定義照合も成功しています（CodexによるNeonへの接続・再照合ではありません）。今後別のDBへ適用する場合は、Neon Consoleで対象Project・branch・databaseを確認し、`information_schema`、`pg_get_constraintdef`、`pg_get_indexdef`、`pg_index`、`pg_get_expr`等でcolumns、identity/default、constraints、PK/FK、indexesを照合してください。同名オブジェクトの不一致時は停止し、既存テーブルを変更・削除しないでください。

DDL適用後の手動確認は、ローカル限定設定でV2画面から新規会話を作成し、質問を1回送信、HTTP 201と会話一覧/履歴を確認します。その後Neonでconversation id/titleと対応するturnのprompt/responseを読み取り、画面再読込後に一覧から同じ会話を再選択して再表示されることを確認します。Gemini実呼出しはAPI料金、Neon保存は永続変更を伴うため、対象と回数を確認したうえで利用者が実行してください。この作業では実Gemini/Neon結合を再試験していません。

#### 利用者によるローカル手動確認

利用者報告によるローカル手動確認では、`/ai/v2/`画面、会話作成、Gemini回答生成、過去会話を踏まえた追加質問、会話間の文脈分離、再読み込み後の再開、Neonへの保存、DDL定義照合、および一覧GET 200・作成POST 201・履歴GET 200・質問POST 201が成功しています。対象Neonは`production` / `neondb`との報告です。これは利用者の手動確認であり、自動テストや使い捨てPostgreSQL試験とは別の証跡で、Codexは再実施していません。Vercel Preview/ProductionでのV2 API動作、Vercel設定、DB rollbackは未確認です。詳細は[`docs/ai/v2/test-results.md`](docs/ai/v2/test-results.md)と[`sql/README.md`](sql/README.md)を参照してください。

V2の自動検証: `pnpm lint`、`pnpm typecheck`、`pnpm format:check`、`pnpm test`、`pnpm build`、`pnpm exec playwright test tests/e2e/ai-v2.spec.ts`。PlaywrightはAPIをroute mockし、実Gemini/Neonへ通信しません。

### Production運用

Productionでは`VERCEL_ENV=production`により、`AI_DEMO_ENABLED=true`でも`POST /api/ai/ask`と`GET /api/ai/history`を503 `DEMO_DISABLED`で停止します。これはAI API単位の制御で、TODO V1/V2は独立しています。TASK-08ではSupertestでこの分岐を確認し、Productionデプロイの匿名GETはVercel SSOへリダイレクトされたため、アプリのProduction応答自体は確認できていません。ProductionへPOSTは行いません。

### 制限事項

- 履歴の保存期間と削除運用は未決定です。
- `ai_qa_logs`の実Neon DDLは未確認・未適用です。既存CHECK制約、PK列、index列順/方向、`created_at` defaultをcatalog関数で照合するレビューが必要です。
- V2のローカル実Gemini・Neon保存/履歴再開は利用者報告で成功していますが、Codexは再実施していません。Vercel Preview/ProductionでのV2動作、実DB rollback、実DBを使うTODO E2Eは未確認です。
- VercelのNode.js runtime、Fluid Compute、実効Function上限、環境変数scope、Dashboardの保護例外は未確認です。Previewアクセス保護が設定画面でも確認できるまでAIを有効化しないでください。

## リアルタイムチャット（ローカル開発専用・既定停止）

`/chat`（および `/chat/`）では、Express + TypeScript + EJS + PostgreSQL + Socket.IO（WebSocket専用）+ `@socket.io/postgres-adapter` を使い、単一ルーム `lobby`（全インスタンス合計最大5 Socket接続）で利用者同士がテキスト会話できます。チャットから Gemini / AI V1 / V2 への呼び出しや自動応答は行いません。

### 公開制御と必要な環境変数名

チャット画面および Socket.IO ハンドシェイクは既定で停止（fail-closed）です。`NODE_ENV=development`、`CHAT_DEMO_ENABLED=true`、`VERCEL_ENV` 未設定のすべてが揃ったローカル環境のみで有効になります。値を Git・ログ・ブラウザへ出さないでください。

- `NODE_ENV`: ローカル有効化時は `development`
- `CHAT_DEMO_ENABLED`: ローカル有効化時は `true`（未設定・`false` は 503 / `DEMO_DISABLED`）
- `VERCEL_ENV`: ローカル有効化時は**未設定**（Preview / Production 等が設定されていると常に停止）
- `DATABASE_URL`: チャット履歴（`chat_messages`）および固定5席リース（`chat_room_seats`）用 PostgreSQL 接続 URL（共有 `requirePool()` を利用）
- `CHAT_ADAPTER_DATABASE_URL`: `@socket.io/postgres-adapter`（`LISTEN/NOTIFY`）専用の Direct / Session 対応 PostgreSQL 接続 URL（Neon の PgBouncer トランザクションモード Pooled URL は使用不可。未設定時はローカル限定フォールバックを行わず `ADAPTER_UNAVAILABLE` で停止）
- `PORT`: 起動ポート（既定 `3000`。複数サーバー起動時は `3000` / `3001` 等に分ける）

### DDL 適用手順

- `sql/chat/050_create_chat_tables.sql`: `chat_messages` / `chat_room_seats`（`lobby` 固定5スロット `1..5`）を非破壊で作成・カタログ照合します。
- `sql/chat/051_create_chat_adapter.sql`: `@socket.io/postgres-adapter` 0.5.0 用の `chat_socket_io_attachments` を非破壊で作成・カタログ照合します。

適用時は対象 Neon ブランチ・DB を確認のうえ、[`sql/README.md`](sql/README.md) の手順に従って事前カタログ確認と手動承認後に実行してください。

### ローカル起動コマンド（単一・複数サーバー）

単一サーバー起動例（`.env` に `DATABASE_URL` と `CHAT_ADAPTER_DATABASE_URL` を設定済みの場合）:

```bash
env -u VERCEL_ENV NODE_ENV=development CHAT_DEMO_ENABLED=true PORT=3000 pnpm dev
```

複数サーバー起動例（同一の共有 PostgreSQL / Direct URL を参照して別ポートで2プロセス起動）:

```bash
# ターミナル 1
env -u VERCEL_ENV NODE_ENV=development CHAT_DEMO_ENABLED=true PORT=3000 pnpm dev

# ターミナル 2
env -u VERCEL_ENV NODE_ENV=development CHAT_DEMO_ENABLED=true PORT=3001 pnpm dev
```

### 自動検証と制限事項

- サーバー単体/結合・静的監査: `pnpm test`（既存103 + チャット15 = 118件）
- Playwright ブラウザ E2E（チャット）: `pnpm exec playwright test tests/e2e/chat.spec.ts`（4件）
- 使い捨て PostgreSQL 16 DDL/席管理・2プロセス Adapter 結合: `TEST_POSTGRES_URL=<disposable-pg16> pnpm exec tsx --test tests/integration/chat-db.test.ts tests/integration/chat-multi-process.test.ts`（7件）
- 利用者による実 Neon 手動確認（2026-12-16 報告・独立再検証なし）: ローカル2サーバー（ポート `3000`/`3001`）で画面表示・ポート間双方向投稿・送信者含む1件表示・再読み込み後の履歴表示・合計5人上限/6人目制限/1人退室後再入室・切断再接続後の履歴復元・Neon 1投稿1行保存・既存 TOP/TODO/AI 動作の成功報告あり。対象 Neon ブランチ/DB名・DDL事前照合ログ・実 Neon 障害系および保護済み Vercel Preview 試験（`TST-33` / `TST-34`）は未確認・BLOCKED です。詳細は [`docs/chat/06_test_results.md`](docs/chat/06_test_results.md) を参照してください。

## リアルタイムチャット V2（複数ルーム・パスワード認証・永続席・既定停止）

`/chat/v2/`（および `/chat/v2`）では、既存チャット V1（`/chat`・デフォルト namespace `/`）とは独立した API（`/api/chat/v2/*`）・Socket.IO namespace（`/chat-v2`）・V2 専用テーブルを用いて、複数ルームの作成・一覧・パスワード認証・維持時間制限（1〜60分整数）・各ルーム最大5席の永続席管理・同タブ再接続時の同席再利用を提供します。V1 を V2 の5部屋上限に数えず、Gemini / AI V1 / V2 とも一切連携しません。

### 公開制御と必要な環境変数名

チャット V2 は既定で停止（fail-closed）であり、**Production（`VERCEL_ENV=production`）では環境変数フラグに関わらず常に `503 DEMO_DISABLED` で停止**します。値を Git・ログ・ブラウザへ出さないでください。

- `NODE_ENV`: ローカル有効化時は `development`
- `CHAT_V2_DEMO_ENABLED`: ローカル有効化時は `true`（未設定・`false` は `503 DEMO_DISABLED`）
- `VERCEL_ENV`: ローカル有効化時は**未設定**。保護済み Preview 検証時は `preview`（後述の2フラグと Origin 一致がすべて必須）
- `CHAT_V2_PREVIEW_ENABLED` / `CHAT_V2_PREVIEW_PROTECTION_VERIFIED`: 保護済み Vercel Preview 限定の起動インターロック（認証の代替ではなく、Deployment Protection による未認証遮断の実測確認後のみ `true` にする）
- `CHAT_V2_ALLOWED_ORIGINS`: 追加許可オリジン（カンマ区切り。Preview 時は `https://${VERCEL_URL}` または本変数のオリジン一致が必須）
- `CHAT_V2_ADMIN_TOKEN`: 講師による検証用ルーム手動終了 API（`POST /api/chat/v2/admin/rooms/:roomId/end`、`X-Chat-V2-Admin-Token` ヘッダ）の認可トークン（未設定時は `503 ADMIN_DISABLED`）
- `DATABASE_URL`: V2 専用5テーブル用 PostgreSQL 接続 URL（共有 `requirePool()` を利用）
- `CHAT_ADAPTER_DATABASE_URL`: `@socket.io/postgres-adapter` 用の Direct / Session 対応 PostgreSQL 接続 URL（V1 停止・V2 のみ有効の構成でも共有 Adapter を初期化）

### DDL 適用手順

- `sql/chat_v2/060_create_chat_v2_tables.sql`: `chat_v2_rooms` / `chat_v2_room_slots`（固定5スロット `1..5`）/ `chat_v2_room_seats` / `chat_v2_messages` / `chat_v2_auth_attempts` を非破壊で作成・カタログ照合します。
- `sql/chat/051_create_chat_adapter.sql`: 未適用の場合は Postgres Adapter 補助テーブル `chat_socket_io_attachments` も適用します。

詳細は [`sql/README.md`](sql/README.md) の「リアルタイムチャット V2」セクションを確認し、対象 Neon ブランチ・DB 確認と事前カタログ照合のうえで手動実行してください。

### ローカル起動コマンド（V1 停止・V2 のみ有効 / 複数サーバー）

単一サーバー起動例（V1 停止・V2 有効）:

```bash
env -u VERCEL_ENV NODE_ENV=development CHAT_DEMO_ENABLED=false CHAT_V2_DEMO_ENABLED=true PORT=3000 pnpm dev
```

複数サーバー起動例（2プロセス + 共有 PostgreSQL / Postgres Adapter）:

```bash
# ターミナル 1
env -u VERCEL_ENV NODE_ENV=development CHAT_DEMO_ENABLED=false CHAT_V2_DEMO_ENABLED=true PORT=3000 pnpm dev

# ターミナル 2
env -u VERCEL_ENV NODE_ENV=development CHAT_DEMO_ENABLED=false CHAT_V2_DEMO_ENABLED=true PORT=3001 pnpm dev
```

### 自動検証と未実施範囲

- サーバー単体/結合・静的セキュリティ監査・回帰: `pnpm test`（既存118 + V2 18 = 136件 PASS）
- Playwright ブラウザ E2E（チャット V2）: `pnpm exec playwright test tests/e2e/chat-v2.spec.ts`（5件 PASS）
- 使い捨て PostgreSQL 16 DDL/トランザクション・独立2プロセス実 Adapter 結合: `TEST_POSTGRES_URL=<disposable-pg16> pnpm exec tsx --test tests/integration/chat-v2-db.test.ts tests/integration/chat-v2-multi-process.test.ts`（9件 PASS）
- 実 Neon への DDL 適用・手動確認および保護済み Vercel Preview 実測（`TST-CHAT-V2-41` / `TST-CHAT-V2-42`）は**未実施（`NOT RUN`）**です。詳細な証跡と未実施区分は [`docs/chat_v2/04_test_results.md`](docs/chat_v2/04_test_results.md) を参照してください。
