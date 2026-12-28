# Agent Orchestrator — v0.1.0 (Bootstrap)

人間とAIが、プロジェクト横断で仕事を発行・実行し、その成果・経験を積み上げるためのローカルオーケストレーター。

## 起動

Node.js 24 以降、pnpm 11 を利用する（Mac / Windows / Linux。今回の検証は Linux）。

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build
pnpm start
```

ブラウザーで http://127.0.0.1:8787 を開く。開発時は `pnpm dev`（Vite の URL を開く）。
初回は Project「Agent Orchestrator」、Agent「もなか」(Demo) と「開発担当」(Codex) が作成される。
Demo は実行系を確認するための固定出力であり、LLMによる分析は行わない。

## Mission ごとの工程と完了条件

New Mission の Workflow から、従来の単一 Task、調査・分析・報告・成果確認、開発用の実装から受入までを選べる。工程ごとの依存関係、担当、必須・任意、完了条件と判断履歴を保持する。設定・実行・制限は [Workflow ガイド](docs/workflows.md) を参照。自己更新を伴う場合は、先に [Updater の移行](docs/self-update.md#構造化-workflow-への移行)を確認する。

## 一周させる（従来の単一 Task）

1. New Mission で目的、現状、期待状態、Workflow requirements を定義する。
2. Agent を選び、「やってほしい」にする。判断待ち・やらなくてもいいは実行しない。
3. Task が実行され、Mission が成果確認待ちになる。ログと成果案を読み、必要に応じて担当 Agent に質問する。
4. 採用、不採用、差し戻しを選ぶ。差し戻しは同じ Mission に依存する新しい Task と成果 Revision を追加する。
5. 採用時に記入した教訓は Agent の project-scoped Memory になる。採用・不採用・取り消しで Mission を閉じると Artifact が一つだけ確定され、実行結果の Revision とログ Asset が Product に加わる。
6. 次の Mission に必要な Asset の Revision を明示的に選ぶ。採用済み結果だけを選ぶか、古い結果や不採用案も資料として使うかは現時点では人間が判断する。

実行中の中断は可能。中断・異常終了後は自動再試行しない。外部操作の成否を確かめて明示的に再試行する。

### Product Filter と固定 Inputs

**出力フィルタ**は Product のどの Asset Revision を候補にするかを定義する。編集のたびに定義版を追加する。**入力フィルタ**は Mission ごとに、使用した出力フィルタの ID・定義版・そこから選んだ固定 Revision を記録する。実行時は発行済みの `inputs` のみを入力として読み、抽出条件を再評価しない。

1. Products で対象 Product の「新規 Filter」を開き、名称・説明を入力する。Artifact の採否、生成元 Mission・Agent、Asset 種別、Asset 名の部分一致（大文字小文字を区別しない）を組み合わせられる。指定した条件のすべてに一致する Revision が対象になる。条件が空なら全件、「手動追加のみ」なら手動指定した分だけを抽出する。
2. 「採用」は Artifact 単位の判断であり、差し戻し前の報告やログも含む。採用された報告だけが必要なときは「採用」と「判断対象の報告だけに絞る」を併用する。判断対象の記録がない旧 Artifact の報告はこの絞り込みから外れる。
3. プレビューの「全件から追加・除外を設定」で、同じ Asset でも Revision ごとに条件を上書きできる。「自動」で手動指定を解除する。保存後は編集・複製・削除と変更履歴の参照が可能。複製は表示した定義を新しい ID で保存する。編集と削除は確認した定義 Revision に対して行い、削除後も履歴を残す。
4. 条件付きの定義は、過去の定義版を使う場合も現在の Product から抽出する。候補自体を保存時点の一覧に限定したいときは「抽出結果を固定する」でプレビューを「手動追加のみ」に変換して保存する。後から追加された Artifact はこの一覧に入らない。
5. New Mission の Inputs で保存済みの出力フィルタを一つ、定義版を明示して選ぶ。現行版と過去の定義版から選択できる。抽出結果を個別または一括で選択・解除し、結果外の Revision も直接追加できる。別の定義に切り替えると直接選択だけが残り、Project を変えると全選択が外れる。選択済み一覧で合計 100 件以内にして発行する。新着 Artifact は自動選択されない。
6. 作成中に定義が変更されたら、選択済み Inputs を確認して旧版を維持するか、別の版を選んで選択し直す。再編集されたら再度確認が必要。削除済みフィルタは新規発行に利用できない。発行済みの Mission 詳細では削除後も当時の定義と各入力の選択元を確認できる。

API では `GET /api/state` の `productFilters` が追記順の定義履歴。 `POST /api/products/:id/filters`（Product ID）に `action` として `create`・`edit`・`delete` を送る。作成・編集には `definition`、編集・削除には確認済みの `target: {filterId, revision}` が必要。型は [filters.ts](src/domain/filters.ts) を参照。

`POST /api/missions` は従来の固定 `inputs` 全件に加え、Filter 利用時に `inputFilter: {filterId, revision, refs}` を指定する。`revision` は使用する定義版で、省略や latest は不可。`refs` は Filter 経由で選んだ `inputs` の部分集合。重複、対象外の Revision、他 Product の入力は拒否する。

旧版の利用時には確認した現行版も `reviewedHeadRevision` に指定する。例えば現行 Rev.3 を確認して Rev.1 で抽出する場合は `revision: 1, reviewedHeadRevision: 3`。照合に使う現行版は省略時に `revision` と同じ値を要求する。定義の競合や削除時は HTTP 409。保存は DB v1 の records に `productFilter` を追加し、既存レコードの補完は行わない。通常のセーブ・移管に履歴を含む。

### 成果確認中の質疑応答

1. Inbox または Missions から成果確認待ちの Mission を開く。成果案の下の「質問を送信」で説明や検証結果の根拠を尋ねる。Demo は引用を含む定型応答。Codex は報告に書かれた内容を説明し、テストの再実行は行わない。
2. 生成中は回答を待つか「回答生成を中断」を選ぶ。単一 Worker のため別の処理中は送信できない。失敗・中断後は「前の質問を再入力」で内容を確認してから手動で送信する。停止・自己更新は回答生成の終了も待つ。異常終了後は再起動時に中断として記録する。
3. 質問は成果や Task、Memory を変更しない。修正が必要なら別欄に指示を書いて「差し戻し」を選ぶ。次の Revision では過去の対話を折りたたんで表示し、新しい回答には渡さない。採用・不採用・取り消しの確定時に対話があれば全 Revision の質問、回答、状態、時刻、対象を「成果確認の対話ログ」として Artifact に追加する。Products からも参照できる。

質問は `POST /api/missions/:id/questions`。本文には確認した `target`、`question`（空白を除き空でなく最大8,000文字）、`previousTurnId`（同一対象の直前の質問 ID、初回は null）を指定する。HTTP 202 で開始した質問を返す。`GET /api/state` の `reviewTurns` で状態（running / completed / failed / cancelled / interrupted）を確認する。中断は `POST /api/missions/:id/questions/interrupt` に `target` と `turnId` を送る。旧対象、重複、回答生成中の確定・差し戻しは HTTP 409。DB v1 の records に reviewTurn を追加し、既存 Artifact の補完は行わない。対話非対応版へ戻した場合、その版では未確定の対話を表示・ログ化できないため、対話のある Mission の確定は対応版で行う。

**Codex の権限と送信範囲**

- 質問では担当 Agent の設定、Mission（目的、Workflow、入力参照など）、対象 Task、固定した成果報告全文、同じ対象の質疑履歴と質問をモデルへ送る。入力 Asset 本文、活動ログ、別の Memory は追加取得しない。長文はモデルの上限で失敗したり、文脈が圧縮されたりする可能性がある。質問・回答は DB、バックアップ、確定ログに残る。機密情報の扱いに注意する。
- `ORCH_CODEX_WRITE` と Task の作業場所を使わず、一時ディレクトリから新規の `codex exec` を起動する。read-only、承認要求禁止、ユーザー設定・ルールの読み込み除外、Web 検索・シェル・アプリ・プラグイン・フック・メモリ等の無効化を指定する。CLI が引数を拒否したら失敗として記録し、通常 Task への切り替えは行わない。
- CLI 自身は認証情報を利用し、モデル通信や一時回答ファイルへの書き込みを行う。read-only は主にモデルが起動するコマンドへの制約で、ホスト全体の隔離やファイルの読み取り禁止を保証しない。CLI の版や管理設定で利用可能なツールが変わり得る。導入前に権限と接続先を確認する。

### 操作対象と履歴

Mission 詳細では、画面を開いた時点の操作対象を固定する。自動更新で対象が変わると操作を停止する。「確認する」で新しい対象を開き、本文や実行結果を再確認する。入力した修正指示・教訓は別の対象に引き継がない。

- `/api/missions/:id/` 以下の `intent`、`interrupt`、`retry`、`revise`、`finalize` には、確認時の `target` が必須。旧画面は再読み込みする。
- `target` は Mission の `status` と `version`、`taskId`、`executionId`（未着手時は null）、`output`（成果確認時の固定 `{assetId, revision}`、それ以外は null）を含む。`src/domain/model.ts` の `decisionTarget` で同一スナップショットから取得する。形式不備は HTTP 400、対象不一致は HTTP 409。対象を差し替えて自動再送しない。
- 新しい操作の活動ログには判断対象を記録する。採用した成果は `outcome === "accepted"` の Artifact の `decisionTarget.output` で特定できる。旧DBの Mission は `version` 未設定を 0 として扱い、既存 Artifact の採用対象は推測・追記しない。

## Codex でオーケストレーター自身を改善する

認証済みの Codex CLI を用意してから、まず read-only で起動する。CLI の認証・モデル利用枠は利用者自身で管理する。

```sh
ORCH_CODEX_ENABLED=1 ORCH_CODEX_WORKSPACE="$PWD" pnpm start
```

PowerShell の場合:

```powershell
$env:ORCH_CODEX_ENABLED = "1"
$env:ORCH_CODEX_WORKSPACE = (Get-Location).Path
pnpm start
```

「開発担当」を選び、docs/bootstrap.md の第1 Mission を発行する。
本物の Codex CLI の実行は利用者の環境で確認する必要がある。今回の自動テストではモック CLI で stdin、引数、標準出力イベント、結果ファイルの取得を確認済み。

### 開発 Mission と Git

1. 稼働版とデータディレクトリから独立した信頼できる開発用 Git リポジトリのルートを `ORCH_CODEX_WORKSPACE` に指定し、`ORCH_CODEX_ENABLED=1`、`ORCH_CODEX_WRITE=1` で起動する。起点コミットのオブジェクト、リポジトリの隣への書き込み権限、Git の設定と CLI 権限を確認する。Push を使う場合は開発リポジトリの `origin` が既に設定済みであること。
2. New Mission で Codex Agent と「開発 Mission」を選び、**完全な小文字 SHA** を確認して発行する。管理起動時は稼働 SHA を入力欄に表示する。開発リポジトリに存在しない SHA や Branch 名は使えない。未指定の通常 Mission と既存の Codex Mission は書き込み設定が有効でも read-only。判断待ち・やらなくてもいいの間は作業ツリーを作らない。
3. 実行ごとに `mission/<Mission ID>/<Execution ID>` とリポジトリの隣の専用 Worktree を作る。起点の追跡対象だけを展開する。未コミットの変更、node_modules やローカル設定は引き継がない。必要な検証準備は Workflow で指示する。成功時に専用ツリーの変更を Git の通常の除外設定で一括保存する。差分なし、Agent による HEAD 変更、保存失敗等は要確認になる。機密ファイルや不要な生成物が混入しないよう事前に除外設定、採用前に差分を確認する。
4. Mission 詳細で成果、起点と固定コミット間の差分、質問・回答を確認する。差し戻しでは直前の成果ツリーを新しい Worktree に展開し、元の起点を親として累積差分をコミットする。これにより差し戻した中間コミットを Push に含めない。再試行では同じ固定入力から別の作業場所を作り、失敗時の編集は元の場所に残す。自動削除はしない。
5. 採用後に **Releases** で対象を選ぶ。採用だけでは Push も更新も行わない。Push は表示された単一の origin と開発 Branch が対象。main への送信は別ボタンで main と入力して再確認する。Force Push はしない。HTTPS（認証情報なし）、GitHub 形式の SSH、試験用の絶対ローカルパスに対応する。送信先に認証情報を埋め込まない。通信断や中断時はリモートの SHA を照合してから明示的に再承認する。
6. 稼働環境への反映は [Updater の導入・更新・復旧手順](docs/self-update.md) を参照。Push は反映の前提ではない。起点が現在の稼働 SHA と異なる場合、差分を自動マージしないので稼働版固有の変更を失わないか確認する。

DB v1 の records に workspace（Execution 単位）と push（試行単位）を追加する。開発成果の Artifact は `git` で Execution、採否判断対象の成果 Revision と固定 SHA を保持する。過去の Artifact・Asset は補完しない。Git オブジェクト自体は DB バックアップに含まれない。開発リポジトリ、Branch、Worktree も保全し、後からパスを変えないこと。

## ローカル自己更新

現在の起動方法に合わせて手順を選ぶ。初回の切替は人間が行う。

- **通常起動（`pnpm start`）** → [管理起動の初回導入](docs/self-update.md#管理起動の初回導入)。通常起動のままでは自己更新できない。
- **旧 Updater で管理中（`pnpm managed`）** → [既存の管理環境からの初回移行](docs/self-update.md#既存の管理環境からの初回移行)。旧端末で対応版を適用し、終了後に適用先で一度だけ `adopt-updater` を実行する。
- **移行済み** → 新しい起動元（`source.cwd`）で同じ設定のまま `pnpm managed` を実行する。[Web からの更新](docs/self-update.md#web-からの更新)と履歴の確認は Releases で行う。履歴の原本はデータディレクトリの `updates/history.jsonl` に残る。

## Settings と Environment Check

Settings で現在の有効値、保存値、反映時期と変更履歴（直近20回）を確認できる。**起動時の環境変数 → SQLite の保存値 → 下表の既定値** の順で優先する。環境変数で固定した項目を画面から変更する場合はその変数を外して再起動する。既存の設定を自動転記しない。「保存値を解除」を選び「設定を保存」で既定値に戻せる。環境変数で固定中の場合は変数が引き続き優先される。

- **Codex 制限時間** はミリ秒で指定する。例として30分なら `1800000` を入力して「設定を保存」。次に開始する Task・回答生成から使用し、実行中の制限時間は変えない。定期セーブは保存時にタイマーを再設定する。どちらも 1000〜2147483647 の整数。
- **有効化・開発時書き込み・Workspace** は次回のサーバー起動時（自己更新による切替を含む）に反映。起動前に待機中の Task と固定された開発先を確認する。Workspace は既存ディレクトリの絶対パスを指定する。書き込みには Codex の有効化と独立した信頼できる Git ルートの明示が必要。通常 Task と検証 Task、質疑は引き続き読み取り専用。開発先を変えても既存 Mission の固定パスや過去の Worktree は移動しない。元の成果を操作する場合は元のパスに戻す。
- **HTTP ポート・データ保存先** は表示専用。ポート変更は起動時、DB の移管は停止後に下記の手順で行う。移管先のパスや権限が変わる場合は、起動前に環境変数で作業場所を指定し、必要に応じて `ORCH_CODEX_WRITE=0`、`ORCH_CODEX_ENABLED=0` を指定する。書き込み許可の前提が失われると起動は失敗する。無効な保存パスは有効な環境変数で上書きして起動し、関連する保存値を解除する。
- 管理起動では [設定対応 Updater への移行](docs/self-update.md#設定対応-updater-への移行) を参照。`ORCH_MANAGED_COMMIT` は内部 IPC 専用。資格情報や任意の環境変数・コマンドは設定できない。

「診断を実行」で現在の local Worker を確認する。失敗・中断した Execution と Push のリンクからは関係する項目を先に表示する。再実行や再承認は行わない。診断時点と障害時点の環境は異なることがある。Push の応答が不明な場合は必ずリモートの SHA を照合する。

- CLI バージョン、`gh auth status`、`codex login status`、Git ルートと origin の Push 先、GitHub API のリポジトリ情報（GET）、作業場所または開発リポジトリの親で一時ディレクトリの作成・書き込み・削除、データ領域の権限と空き容量、別プロセスからの読み取り専用 SQLite integrity_check、HTTP 待受、Updater の IPC と対応機能を確認する。コマンドごとに6秒で打ち切る。CLI は通常の PATH から解決するため信頼できる環境で利用する。
- Git の接続確認は github.com の標準 HTTPS / SSH とローカル絶対パスに限定する。匿名 HTTPS と非対話 SSH（既知のホスト鍵が必要）で `ls-remote` を使用し、Git の資格情報ヘルパーやユーザーの SSH 設定を使わない。実際の Push 経路とは異なることがある。gh の pull / push 権限はアカウントの申告値で、トークン範囲、ブランチ規則、実際の Push の成功やモデル利用枠は保証しない。CLI の認証状態を判定できなければ未確認とする。
- 診断の生出力は記録しない。新規 Codex 活動ログはイベント種別と分類したエラーに限定する。既存ログ・成果・人間の入力は変更しないため、機密情報を含めないこと。
- `GET /api/settings` の session と revision に対し `POST /api/settings` で changes（変更項目のみ）と任意の reset（解除キー配列）を送る。競合時は HTTP 409。再読込後に人間が確認する。`POST /api/environment/check` は空オブジェクトで実行し、同時実行を拒否する。DB v1 の records に settings と environmentCheck を追記し、既存レコードの補完や書き換えは行わない。通常のバックアップに含まれる。

## 保存と移管

- 状態 DB: `data/state.sqlite`（WAL使用）
- 定期セーブ: 既定5分。Settings の「保存」で手動実行。
- Shutdown または Ctrl+C: 新しい Task を止め、現在の Task 終了を待ち、SQLite backup を作成して終了する。
- 強制終了時に実行中だった Execution は、再起動時に interrupted / blocked として記録する。
- 移管: 新しい環境で同版のコードと依存関係を用意し、元のサーバーを終了してから最新の `data/saves/*.sqlite` を新しいデータディレクトリの `state.sqlite` にコピーする。既存 DB や WAL/SHM を上書きせず、新規ディレクトリで起動する。Codex の作業ツリー・認証・外部ファイルは別途移管する。
- 同一 DB を複数サーバーが同時利用する構成は未対応。バックアップは同一ディスクに置くため別媒体にもコピーすること。

| 環境変数 | デフォルト |
|---|---|
| ORCH_PORT | 8787 |
| ORCH_DATA_DIR | data |
| ORCH_AUTOSAVE_MS | 300000 |
| ORCH_CODEX_ENABLED | 0 |
| ORCH_CODEX_WORKSPACE | 起動ディレクトリ |
| ORCH_CODEX_WRITE | 0 |
| ORCH_CODEX_TIMEOUT_MS | 600000 |

## 構造

- `src/domain/model.ts`: ドメイン型
- `src/domain/workflow.ts`: 工程定義、依存関係、テンプレート
- `src/server/workflow.ts`: 工程の実行と判断、完了条件の照合
- `src/server/preview.ts`、`src/server/preview-worker.ts`: 固定版のプレビュー
- `src/server/store.ts`: SQLite 永続化、状態遷移、ログ、Artifact と Asset
- `src/server/engine.ts`: スケジューラー、Execution、停止と再開
- `src/server/harness.ts`: Demo / Codex CLI adapter
- `src/server/git.ts`: 専用 Worktree、コミットと Push
- `src/updater/`: 管理起動、リリース検証、切替と履歴
- `src/server/api.ts`: ローカル REST API
- `src/web/`: Dashboard
- `tests/`: 回帰テスト

## 初期実装の対象外

複数 Worker・並行実行、自律的 Mission 発見、Workflow の自動分解・条件分岐、外部サービス/ファイルの Version adapter、実ファイルや Git revision の Asset 化、Agent の skill/plugin/MCP 管理、自動的な記憶要約、利用量/費用の集計と予算停止、権限外リソースの個別承認と相談、実行中の双方向修正指示、認証付きのリモート UI、自動 DB 巻き戻し、Updater 自身の自動更新。現在は単一 Worker で工程を順に実行する。Updater とプレビューはそれぞれ専用プロセスを使う。

ローカルの利用者を信頼する実験的実装。外部公開しないこと。ログには入力やモデルの出力が含まれる可能性があるため、機密情報を含むデータを保存する際は注意。Asset の変更禁止はアプリケーションレベルでの保証であり、DB の直接操作に対する耐改ざん性はない。
