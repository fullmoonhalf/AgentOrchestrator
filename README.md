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

## 一周させる

1. New Mission で目的、現状、期待状態、Workflow requirements を定義する。
2. Agent を選び、「やってほしい」にする。判断待ち・やらなくてもいいは実行しない。
3. Task が実行され、Mission が成果確認待ちになる。ログと成果案を読み、必要に応じて担当 Agent に質問する。
4. 採用、不採用、差し戻しを選ぶ。差し戻しは同じ Mission に依存する新しい Task と成果 Revision を追加する。
5. 採用時に記入した教訓は Agent の project-scoped Memory になる。採用・不採用・取り消しで Mission を閉じると Artifact が一つだけ確定され、実行結果の Revision とログ Asset が Product に加わる。
6. 次の Mission に必要な Asset の Revision を明示的に選ぶ。採用済み結果だけを選ぶか、古い結果や不採用案も資料として使うかは現時点では人間が判断する。

実行中の中断は可能。中断・異常終了後は自動再試行しない。外部操作の成否を確かめて明示的に再試行する。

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

コード変更を委任する段階では、稼働中のソースとは別の作業ツリー・ブランチを用意し、`ORCH_CODEX_WORKSPACE` をその場所に変更した上で `ORCH_CODEX_WRITE=1` を設定する。実行前に作業ツリーの内容、CLI の設定、権限、利用枠を確認する。
CLI の結果を採用しても、Git merge、push、deploy は行わない。変更差分とテストを人間が確認する。API から unrestricted mode を指定する機能はない。

## ローカル自己更新

[導入・更新・復旧手順](docs/self-update.md) を参照。対応版を一度手動で導入し、既存 v1 DB を `pnpm managed <初期版の完全SHA>` で管理する。以降は元のディレクトリで `pnpm managed` を使う。採用済み Artifact と更新先コミットを別途端末で確認する。採用だけでは更新されない。更新履歴はデータディレクトリの `updates/history.jsonl` に残る。通常の `pnpm start` では自己更新できない。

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
- `src/server/store.ts`: SQLite 永続化、状態遷移、ログ、Artifact と Asset
- `src/server/engine.ts`: スケジューラー、Execution、停止と再開
- `src/server/harness.ts`: Demo / Codex CLI adapter
- `src/server/api.ts`: ローカル REST API
- `src/web/`: Dashboard
- `tests/`: 回帰テスト

## 初期実装の対象外

複数 Worker・並行実行、自律的 Mission 発見、Workflow の自動分解と一般 DAG、外部サービス/ファイルの Version adapter、保存可能な Filter 定義、実ファイルや Git revision の Asset 化、Agent の skill/plugin/MCP 管理、自動的な記憶要約、利用量/費用の集計と予算停止、権限外リソースの個別承認と相談、実行中の双方向修正指示、認証付きのリモート UI、自動 DB 巻き戻し、Updater 自身の自動更新。現在は単一ローカルプロセス、文字列 Asset、手動フィルター（固定参照選択）、成果レビューと中断を優先した。

ローカルの利用者を信頼する実験的実装。外部公開しないこと。ログには入力やモデルの出力が含まれる可能性があるため、機密情報を含むデータを保存する際は注意。Asset の変更禁止はアプリケーションレベルでの保証であり、DB の直接操作に対する耐改ざん性はない。
