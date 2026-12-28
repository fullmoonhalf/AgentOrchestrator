# ローカル自己更新と復旧

macOS の対話端末、Node.js 24、pnpm 11、ローカル Git、既存の v1 DB が前提。Updater は元のチェックアウトで動き続け、サーバーだけを別プロセスで交代する。Web UI の明示的な承認と端末からの申請は同じ Updater の切替処理を使用する。Mission の実行と採用だけでは更新を開始しない。

すでに `pnpm managed` で運用している場合は [既存の管理環境からの初回移行](#既存の管理環境からの初回移行)へ進む。以下の `<…>` は山括弧ごと確認した値に置き換える。SHA はすべて小文字の完全なコミット SHA を使う。

## 管理起動の初回導入

対象は通常起動で運用しており、データディレクトリに `updates/current.json` と `updates/history.jsonl` がどちらもない環境。片方だけ残っている場合は初期化せず、[障害と復旧](#障害と復旧)を参照する。

1. 人間が導入するコードと完全なコミット SHA を確認する。対応版をクリーンな専用チェックアウトに用意し、`pnpm install --frozen-lockfile`、`pnpm test`、`pnpm build` を実行する。元のチェックアウトと依存関係、ビルド結果は保持する。別の作業ツリーで開発する。
2. 更新機能のない旧版からの初回切替は手動。稼働版を通常の Shutdown で終了し、実行終了、保存成功、プロセス終了を確認する。データ一式を別媒体にも保全する。旧版は新しい排他制御を認識しないため、同じ DB で並行起動しない。
3. 手順1の専用チェックアウトで、既存のデータディレクトリを絶対パスで指定する。Web 反映を使う場合は、先に下記の[開発設定](#4-開発設定)を行う。初期版の SHA は手順1で確認した値を使う。

```sh
export ORCH_DATA_DIR="<既存データディレクトリの絶対パス>"
export ORCH_PORT="<従来のポート番号>"
pnpm managed <初期版の完全SHA>
```

新規の検証環境では、空の専用ディレクトリで通常起動してプロジェクトを作成し、正常終了してから管理を開始する。DB 不在、未知のスキーマ、別プロセスのロック、HEAD 不一致、未確認の変更があれば停止する。以降は同じ環境変数、同じ元ディレクトリで **引数なしの `pnpm managed`** を使う。管理開始後の通常起動は拒否する。

## 既存の管理環境からの初回移行

**旧 Updater でサーバーを更新した後、起動元を一度だけ切り替える。** すでに対応版のサーバーを適用した場合は、手順1で稼働 SHA と成功記録を確認し、手順3へ進む。旧 Updater のままでは Web 反映は使えない。

### 1. 旧 Updater 端末で移行前の状態を控える

1. `status` を入力し、次の値を記録する。実行中・待機中の Task、回答生成、未完了の外部操作を確認する。起動確認後は Scheduler が再開するため、意図しない実行の懸念があれば作業を止める。`pending` があれば先に[復旧](#障害と復旧)する。

   | 記録する値 | 用途 |
   | --- | --- |
   | `source.cwd` | 旧 Updater を起動した場所。初回の Git オブジェクトの取得先 |
   | `current.cwd` と `current.commit` | 現時点の稼働場所と SHA。適用後に再確認する |
   | 表示された `…/updates/history.jsonl` の場所 | `updates` の親が既存の `ORCH_DATA_DIR`。ポート等は起動設定から控える |

2. Settings の「保存」で成功を確認し、該当する `saves/*.sqlite` と更新記録を別媒体に保全する。旧ディレクトリ、依存関係、ビルド、開発 Git、Worktree を残す。
3. ローカルの `GET /api/state` の `artifacts` から、対象 Mission の `outcome` が `accepted` の **Artifact の `id`** を控える。人間が `decisionTarget.output` の Asset ID・Revision と実際のコード差分を照合し、対応版の SHA を確定する。成果案しかない場合や対応が不明な場合は進まない。旧版は Artifact と Git コミットの対応を自動検証できない。

### 2. 対応版を用意し、旧 Updater で適用する

別のシェルで、開発 Git と旧 `source.cwd` の双方から対象コミットが読めるか確認する。次の各行は個別に実行し、どちらも `commit` と表示されることを確認する。同じ Git の Worktree 間でオブジェクトを共有していれば取得は不要。

```sh
DEV="<開発用Gitルートの絶対パス>"
SOURCE="<旧source.cwd>"
SHA="<レビューした対応版の完全SHA>"
git -C "$DEV" cat-file -t "$SHA"
git -C "$SOURCE" cat-file -t "$SHA"
```

開発 Git に存在し、旧 `source.cwd` にだけ足りない場合は、以下でローカルから固定コミットを取得する。稼働ツリーの checkout、merge、GitHub への Push は不要。依存パッケージも事前に隔離した開発環境で用意する。Updater のインストールはオフラインで実行される。

```sh
git -C "$SOURCE" fetch --no-tags --no-write-fetch-head "$DEV" "$SHA"
git -C "$SOURCE" cat-file -t "$SHA"
```

旧 Updater の対話端末に `apply <採用済みArtifact ID> <対応版の完全SHA>` を入力する。表示された判断対象と新旧 SHA を照合し、人間が切替を承認するときだけ `approve <対応版の完全SHA>` を入力する。同じ操作 ID の `succeeded` を待つ。失敗・中断・応答不明なら再送せず、[障害と復旧](#障害と復旧)へ進む。

### 3. 対応版の稼働場所を確認して旧 Updater を終了する

旧端末で再度 `status` を入力する。`pending` がなく、**適用後の `current.commit` が承認した SHA と一致**することを確認し、**適用後の `current.cwd`** と `previous` を控える。`quit` を入力し、`Shutdown save:` の保存先と正常終了を確認する。両プロセスが終了したらデータディレクトリ一式を別媒体にも保全する。同じ DB で並行起動しない。

### 4. 開発設定

シェルで以下を設定する。既存のポート（既定は 8787）、保存間隔、タイムアウトなどを引き継ぐ。開発用 Git は起動元、稼働先、データディレクトリと重ならず、互いに親子でもないルートを指定する。[開発 Mission の設定](../README.md#開発-mission-と-git)と Codex への書き込み許可を確認した場合のみ、次の設定で Web 反映を有効にする。

```sh
export ORCH_DATA_DIR="<既存データディレクトリの絶対パス>"
export ORCH_PORT="<従来のポート番号>"
export ORCH_CODEX_WORKSPACE="<開発用Gitルートの絶対パス>"
export ORCH_CODEX_ENABLED=1
export ORCH_CODEX_WRITE=1
```

### 5. 新しい起動元に切り替える

```sh
cd "<適用後のcurrent.cwd>"
git rev-parse HEAD
```

移動に成功し、表示が手順3の完全 SHA と一致したら、その場所で次を一度だけ実行する。ここで依存関係の再インストールや再ビルドは行わない。

```sh
pnpm managed adopt-updater <適用後のcurrent.commitの完全SHA>
```

このコマンドはパス、SHA、作業ツリー、Web ビルドを検証し、`current.json` の `source` を `current` に切り替えてサーバーを起動する。DB v1 はそのまま使用する。Artifact・Asset の書き換えや SQL の手動実行は不要。

### 6. 移行完了を確認する

- 端末で `updater-adopted`、`verified` と操作プロンプトを確認する。`status` の `source.cwd` と `current.cwd` が手順3の場所で、両方の SHA が承認した値、`previous` が保持され、`pending` がないことを確認する。
- ブラウザーを再読み込みし、Releases の稼働 SHA、更新履歴、既存の Mission と成果を確認する。`GET /api/state` の `runtime.commit` が一致し、開発設定を有効にした場合は `runtime.managed` が `true` であることを確認する。旧版経由の適用元 Mission は「不明」のままでよい。新方式で採用した開発成果がない場合は候補が空でも正常。確認のための Push・再適用は不要。
- **次回からは手順5の起動元（`source.cwd`）で手順4の設定を引き継ぎ、引数なしの `pnpm managed` を使う。** 以後の更新で `current.cwd` が変わっても起動元は変えない。

### 移行中に起動できなかった場合

全プロセスの停止を確認し、`$ORCH_DATA_DIR/updates/current.json` の `source.cwd`、`current`、`pending` と `history.jsonl` を読み取る。起動元の保存はサーバーの起動確認より先に行われる。`updater-adopted` の行だけで成否を判断しない。

- 起動元が旧パスなら、手順3以降のパス・SHA・設定を再確認する。旧 Updater で再開する場合は旧 `source.cwd` で `pnpm managed` を使う。
- 起動元が新パスなら、原因を解消して新 `source.cwd` で `pnpm managed` を使う。`adopt-updater` は繰り返さない。
- 記録に矛盾がある場合は起動を保留し、ファイルを編集・削除せず人間が調査する。未完了の切替や直前のサーバーへの切り戻しは[障害と復旧](#障害と復旧)を参照。ロールバックでも Updater の起動元と DB は戻らない。開発 Mission を認識できない旧版に戻す前に待機中の仕事を確認し、旧版で開発 Mission を実行・確定しない。

## 構造化 Workflow への移行

管理起動のサーバーと Updater の両方に対応が必要。既存の更新プロトコル v1 と DB v1 を継続する。手動で DB の書き換えを行わない。

1. 既存環境では、まず従来の単一 Task の Mission で対応版をレビューし、Artifact を確定する。実行中・待機中の仕事、更新の pending、稼働 SHA とバックアップを確認する。旧 Updater と旧サーバーを残しておく。
2. [既存環境からの移行手順](#既存の管理環境からの初回移行)のとおり採用済み Artifact と固定 SHA で対応サーバーを適用し、正常停止・保全後に、適用先のクリーンなディレクトリで `pnpm managed adopt-updater <適用した完全SHA>` を一度実行する。以前に Web 更新対応版へ移行済みの場合も、今回の対応版を起動元にする必要がある。新規導入で対応版を起動元にした場合は adopt-updater 不要。
3. `status` とブラウザー再読み込み後の `GET /api/state` を確認する。稼働 SHA、履歴と既存成果が一致し、開発設定有効時に runtime.managed と runtime.workflowApply がともに true になってから[開発 Workflow](workflows.md)を発行する。以後はこの起動元で引数なしの `pnpm managed` を使う。
4. 未確定の構造化 Mission がある間、対応 Updater は Workflow 非対応サーバーへの DB 引き渡しを拒否する。切り戻し先にも対応版を用意する。旧 Updater での起動、並行起動、旧 DB への上書き復元は行わない。切替途中で拒否された場合は[障害と復旧](#障害と復旧)に従い、保持している対応版に復旧する。

### 反映承認と最終確定の分離

構造化した開発 Mission に限り、確認済み Artifact の代わりに明示された反映承認を使える。Mission の工程操作からのみ申請できる。従来の Web API、端末の apply、Push の Artifact 要件は変わらない。

サーバーと Updater が、工程の順序、実装と検証の Execution・Workspace、報告の固定 Revision、レビュー、プレビューの完了または省略、反映承認の Execution、稼働 SHA、履歴、反映操作 ID を照合する。事前検証後にも再照合する。Updater は反映操作 ID を履歴と適用元に記録する。サーバーは受付応答だけを待ち、切替の終了を待つ Worker を作らない。稼働版と成功記録の照合は再開後に行う。反映の成功、受入確認、最終確定はそれぞれ独立した記録となる。

## Web からの更新

- [開発 Mission の設定](../README.md#開発-mission-と-git)で起動する。Releases で採用済み成果の Artifact、Revision、起点、差分、完全 SHA、現在の稼働 SHA を照合し、「稼働環境に反映」で明示的に承認する。端末での二重入力は不要。開発リポジトリからローカル clone を作成するため、元のリポジトリへの Fetch は不要。
- `POST /api/updates/apply` は確認対象の artifactId、missionId、executionId、output（assetId と revision）、commit に加え、稼働 SHA の from、直前の更新操作 ID の previousId（履歴なしは null）、approval の apply を要求する。サーバーと Updater の双方が DB の固定対象を検証する。並行切替は拒否する。HTTP 202 は受付を示し、成功は履歴で確認する。シェルや更新先パスを指定する機能はない。
- Push は別の `POST /api/git/push` で同じ固定対象と remote、branch、同一 Artifact の直前の Push 試行 ID の previousId（初回 null）、approval の push または push-main を要求する。`GET /api/workspaces/:executionId/diff` は固定 SHA 間の差分を返す。巨大な差分（出力上限 8 MiB）やバイナリはローカルでも確認する。
- 検証、保存、停止、起動確認の途中で Web 接続が切れることがある。同一ポートで復帰すると画面は再接続し、ビルド ID または API 世代が異なる場合に再読み込みを促す。表示が戻らない場合は Updater の端末と履歴を確認する。操作は自動再送されない。過去の適用元が current.json に記録されていない場合は「不明」と表示する。
- 既存のローカル信頼モデルを前提とする。承認はローカル API への明示的な操作であり、本人認証はない。ローカルプロセスと設定済み Git リポジトリ、テストコードを信頼できる環境でのみ使う。

## 端末からの更新

- 開発用の別作業ツリーで固定コミットを用意し、開発 Mission では設定済みの開発リポジトリ、従来の成果では元の Git リポジトリからそのオブジェクトが見えることを確認する。開発成果には必ず一致する採用済み Artifact を指定する。Updater はネットワークから Git 参照を取得しない。対象は更新プロトコル v1、DB v1 に対応した版に限定する。
- 人間が成果を確認して採用する。`GET /api/state` の `artifacts` で対象の `id`、`missionId`、`outcome`、`decisionTarget.output` を読む。旧 Artifact の採用 Revision が不明な場合は利用不可。必要に応じて新しい Mission で固定コミットのレビューを行う。過去の履歴は補完しない。
- **人間が成果と実際のコード差分の対応を確認する。** 報告書の本文から SHA を抽出したり、Git 差分と報告書の同一性を自動判定したりしない。テストやインストール処理も含めてレビューする。別ディレクトリで実行するコードにはローカル利用者の権限がある。悪意あるコードを隔離する OS サンドボックスは提供しない。
- Updater の端末に次の2行を順に入力する。2行目は表示された Project、Mission、Artifact、Task、Execution、成果 Revision と新旧 SHA の確認後に入力する。完全な小文字の SHA のみ有効。確認不一致は取り消しになる。

```text
apply <Artifact ID> <更新先SHA>
approve <更新先SHA>
```

1. 元と稼働版の HEAD、作業ツリー、Web ビルドを照合する。元ディレクトリの隣に作る独立したローカル clone で対象を detached checkout し、`pnpm install --offline --frozen-lockfile`、`pnpm test`、`pnpm build` を実行する。ローカルストアに依存が足りない場合も旧版は継続する。必要な依存は事前に開発環境で用意する。
2. 再照合後に復旧情報を保存する。新規 Task と書き込みを制限し、実行中の処理を待ち、通信を閉じ、最終 SQLite バックアップを取る。終了コード、保存通知、バックアップと現 DB の一致を確認する。実行の強制終了や不明な結果の自動再試行はしない。
3. 新版に IPC で接続後、同じデータディレクトリを渡す。Scheduler 停止中に SQLite の整合性、全 records と events のダイジェスト、ローカル HTTP の状態読込、コミットを照合する。成功後に実行を再開し、応答を確認して稼働版を記録する。中断された Execution は既存の interrupted / blocked 処理に従う。
4. `status` で元、稼働版、直前の版、ログの場所を表示する。`/api/state` の `runtime.commit` でも確認できる。終了は `quit` または Web の Shutdown。ページは更新後に再読み込みする。

## 障害と復旧

`$ORCH_DATA_DIR/updates/current.json` に起動先と未完了の切替を保存する。同ディレクトリの `history.jsonl` は追記式。操作 ID で `approved`、`draining`、`stopped`、`verified`、`succeeded` または失敗・中断を追跡できる。最後の行だけで成功を推定しない。電源断等で終端記録がない場合は、稼働状況、ログ、外部操作の成否を確認する。

- **事前検証失敗**。旧版は継続する。原因を確認し、修正したコミットを再レビューして新たに申請する。
- **停止開始後の失敗**。自動切替を中止する。プロセス終了、現 DB、バックアップ、待機中の仕事と外部操作を人間が確認する。元の場所で `pnpm managed` を実行し、表示された旧 SHA と復旧先を確認して `recover <旧SHA>` を入力する。未完了の更新は再実行しない。
- **成功後の切り戻し**。端末で `rollback <直前のSHA>` と入力し、`approve <直前のSHA>` で確認する。保持した検証済みディレクトリを再照合し、同じ停止・保存・起動確認を行う。切替後の新しいデータも現 DB に残る。
- **DB 不一致、破損、非互換**。再開を保留し、現 DB と WAL/SHM、保存ファイルを別途保全する。保存先は `stopped.backup` または `saves/` の停止時の記録で確認する。旧 DB の上書き復元は行わない。バックアップからの復元が必要なら、人間が更新後のデータ差分や外部処理の重複実行リスクを調査する。隔離したコピーで待機中の仕事も確認し、復元方針を決めるまで Scheduler を起動しない。

同時実行の排他には専用 SQLite ファイルのロックを使う。ファイルの存在自体は稼働を意味しない。リリースと保存ファイルは自動削除されない。過去のディレクトリは稼働・復旧に必要な参照を確認してから管理する。Updater 自身、依存の自動取得、DB スキーマ移行、他 OS の動作保証は対象外。

## 隔離試験

`pnpm test` と `pnpm build` に加えて `pnpm test:update` を実行する。結合試験は Python 3.9 以降の標準ライブラリで擬似端末を用意し、一時 Git リポジトリ内のテスト用コミットと専用 SQLite DB、127.0.0.1 の空きポートを使う。テスト時の承認入力は試験データ専用。実モデルや実環境の更新は行わない。

## 設定対応 Updater への移行

設定履歴は既存 DB v1 と同じバックアップに含まれる。対応版は起動ごとに保存値と環境変数から開発先を決め、稼働中に変更しても次の起動までは同じパスで証拠を照合する。IPC protocol 1 の open に設定対応バージョン 1 と Updater 起動元を追加した。旧 Updater では保存値だけによる開発用 Git の書き込み許可は使えない。

1. 管理端末で保留中の切替がないことを確認し、実行予定と実行中の仕事・外部操作・稼働 SHA・起動元を記録する。Settings から DB を保存し、更新履歴、Git と作業場所も保全する。旧版で指定済みの環境変数は維持する。
2. 既存のレビュー・承認手順で対応サーバーを適用する。成功、稼働 SHA、履歴を確認し、[既存の管理環境からの初回移行](#既存の管理環境からの初回移行) の手順3〜6で正常停止、バックアップ、対応版の current.cwd からの一度限りの adopt-updater を行う。失敗時に再承認や上書き復元を自動で行わない。
3. Environment Check の Updater で設定 v1 と Workflow v1 を確認する。環境変数から画面管理へ移す場合は待機中の仕事がない時に停止し、移行する変数だけを外す。ORCH_DATA_DIR は同じ絶対パスを維持する。新しい source.cwd から引数なしで管理起動し、Settings で元の値を確認して保存する。書き込みを有効にする場合は開発用 Git と Codex 有効化も指定する。再度正常停止・起動後に有効値を確認する。
4. 非対応サーバーへ戻す場合、その版は保存した設定を読まない。切替前に旧版が必要とする環境変数と権限を確認する。DB は戻さない。再び対応版に切り替えると保存済み設定が使われる。
