# Mission ごとの Workflow

New Mission の **Workflow** は既定で従来の単一 Task。選択すると発行時点の工程定義を Mission に固定する。自由記述の Workflow requirements は従来どおり Agent に渡す。発行後の定義変更、条件分岐、並列実行、自動生成は扱わない。

## 調査・分析・報告・成果確認

1. 開発 Mission を選択せずに「調査・分析・報告・成果確認」を選ぶ。各行を開くと目的と実行内容を編集できる。先頭は成果を作る必須 Agent 工程。後続には Agent の報告、Human の確認と質疑、System の固定報告チェックを配置できる。必要に応じて工程を追加・削除し、依存先を複数選ぶ。判断メモを必須にする設定もある。
2. 「やってほしい」で開始する。「判断待ち」「やらなくてもいい」の間は動かない。Agent は Mission の担当を使い、実行ごとに固定 Revision の報告を残す。Demo の場合は定型出力による動作確認だけを行う。
3. Mission 詳細で工程、依存先、条件、現在の操作を確認する。必須の Agent 工程は順次実行される。任意なら実行か省略を選ぶ。System のチェックは「この工程を実行」で対象報告の存在、種類と本文を照合する。事実性の判定は人間が行う。
4. 成果確認で対象の報告を読み、必要なら質問する。回答中の判断はできない。「確認して次へ」で確認を記録し、全工程が解決した後に「採用して Mission を完了」で Artifact を確定する。反映、Git、Updater の設定は不要。

## ソフトウェア開発

[開発用 Git の設定](../README.md#開発-mission-と-git)と[対応版 Updater の導入](self-update.md#構造化-workflow-への移行)を済ませる。Releases で稼働版と履歴を確認する。

1. New Mission で Codex Agent、開発 Mission、起点の完全 SHA、「ソフトウェア開発・反映・受入」を選ぶ。必須の承認順は固定。プレビューを必須に変更できる。
2. 実装は既存の専用 Worktree で実行する。検証は実装コミットの別 Worktree で Codex を read-only で起動する。実装報告と検証報告は別 Revision。HEAD、変更の有無と、検証報告の最終行が単独の `VERIFIED` かを検査する。これは Agent の申告であり、テスト成功の保証はない。依存の追加準備や書き込みが必要な試験はこの段階でできない場合がある。結果と未確認点をレビューする。
3. Task graph で両報告、Workspace で差分を読む。質疑応答の対象は検証報告。「確認して次へ」がレビューの承認になる。
4. プレビューは「起動」→「開く」→「停止」→「確認して次へ」。任意の場合は「この工程を省略」でも進める。起動中は確定、差し戻し、省略はできない。
5. 反映承認で起点、稼働 SHA、候補 SHA、差分を照合する。特に起点が稼働版と異なる場合は、稼働版の変更が失われないか確認する。承認後も切替は始まらない。Publish・反映の「稼働環境に反映」でローカル Updater に申請する。Git Push は含まれない。HTTP 202 は受付であり、再送しない。
6. Releases と Updater 端末で同じ操作 ID の履歴を確認する。再接続後は画面を再読み込みする。成功記録と現在の適用元が一致したら受入確認に進む。稼働版で期待状態を満たすかを人間が確認する。受入と最終確定は別操作で、双方で再度稼働版を照合する。採用後の Push は従来どおり Releases で別途承認する。

### プレビューの範囲

信頼できる本アプリの Web クライアント用。ホスト側の専用子プロセスで固定 SHA を独立したローカル clone に展開し、ホストの Vite・React と依存を使ってビルドする。作業場所、HOME、SQLite、127.0.0.1 の空きポートを分離する。候補側のサーバー、Vite 設定、インストールスクリプト、Scheduler、Codex、Updater を起動しない。読み取り専用のサンプルデータを公開し、書き込み API を拒否する。ブラウザーの接続先は CSP で制限する。停止・親の正常終了時は専用プロセスを閉じ、一時領域を削除する。異常終了後に一時領域が残る場合がある。

候補の依存変更や独自のビルド設定、バックエンド変更、実データに対する操作は確認できない。リンク、サブモジュールは扱わない。悪意あるコードに対する OS サンドボックスではない。対象のソースと依存をレビューしてから起動する。

## 定義と状態

`POST /api/missions` の任意の `steps` 配列に工程を 1〜32 件指定する。例は [research と software](../src/domain/workflow.ts)。各工程に固有の `id`、`objective`、`instruction`、`dependsOn`（工程 ID の配列）、`required`、下表の組を指定する。Human では `requireNote: true` で確認・承認に空白以外の判断メモを要求できる。

| actor | action | condition | 判定 |
| --- | --- | --- | --- |
| Agent | report | reported | 空でない報告 |
| Agent | implement | committed | 報告と固定コミット |
| Agent | verify | verified | 同一 SHA と検証成功の申告 |
| Human | review | confirmed | 成果確認 |
| Human | preview | previewed | 起動・停止後の確認 |
| Human | approve | approved | 固定対象の反映承認 |
| System | apply | applied | 更新成功と稼働版の一致 |
| Human | accept | accepted | 稼働版の受入 |
| System | check | present | 固定報告の存在と本文 |

重複 ID、存在しない依存、循環、主体や条件の不一致は発行時に拒否する。実行可能な工程を定義順で一つずつ選び、開始時にも依存先を照合する。工程は pending から queued または waiting に進む。実行中は running、完了は completed。任意工程の明示的な skipped は依存を解決する。未判断の任意工程は残せない。failed / cancelled / interrupted は自動再実行しない。

`GET /api/state` の `mission.flow` が定義と進捗を保持する。各活動には Task と Execution があり、複数依存は工程に保持する。Task の dependsOn は元の報告を参照する。判断対象は flow.result の固定 Task、Execution、Asset Revision と開発時のコミット。操作には表示した `decisionTarget` を使う。変化時は HTTP 409。確認した内容を別の対象に転用しない。

`POST /api/missions/:id/workflow` は `target`、`stepId`、`action`、任意の `feedback`、開発時は `commit` を受ける。操作は confirm、skip、run、start、stop、approve、apply、retry に限定。approve と apply には `from` と `previousId`（確認した稼働 SHA と更新操作 ID、初回は null）も必要。任意コマンドは受け付けない。Agent の再試行、差し戻し、最終確定は既存 API を使う。

### 障害時

- 失敗・中断後は外部操作の成否を確認する。Agent の再試行では新しい Execution を作る。任意工程は明示的に省略できる。再起動で中断されたプレビューは再度起動する。
- 反映の失敗、中断、結果不明では[復旧手順](self-update.md#障害と復旧)に従う。成功を推測しない。再試行は反映承認まで戻り、新しい承認と操作 ID が必要になる。履歴が読めない場合は人間が稼働状況と保存先を確認する。
- 受入上の問題は必要に応じて Updater 端末で直前の検証済み SHA への rollback を明示承認する。差し戻しだけで稼働版は変わらない。修正指示による差し戻しは先頭から再実行し、以前の承認を無効化する。元の起点と直前の成果ツリーを使うため、新しい起点が必要なら別 Mission を発行する。
- DB v1 の既存データは変換しない。状態と判断を SQLite の同一トランザクションで記録し、過去の Task、Execution、活動ログ、Asset Revision を保持する。全条件の充足後に採否を確定する。途中の取り消しは cancelled として閉じる。いずれも Artifact は一つで、確定済み Artifact は変更しない。
