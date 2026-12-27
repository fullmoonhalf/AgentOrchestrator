# 自己改善への移行

最初から汎用的な自律オーケストレーションを作らず、まずこのリポジトリ自身を実際の仕事として扱う。

## Mission 1 — Bootstrap のレビュー（read-only）

- Project: Agent Orchestrator
- Agent: 開発担当
- Current state: 単一Workerの実験用実装。Demoによる一連の実行、SQLite保存、成果レビューがある。
- Desired state: 現状と設計のギャップを実コードとテストに基づいて整理し、次の実装Mission候補を優先度付きで得る。
- Objective: 現在の実装をレビューし、自己改善を始めるうえで不足している機能を特定する。
- Workflow requirements: README、AGENTS.md、実コード、テストを確認。コードを書き換えない。事実と提案を区別して根拠を示す。
- Acceptance: 不足機能、候補Mission、受入条件と依存関係が明確。人間が成果を確認。

## Mission 2 — ソースコードをAssetとして管理する

Mission 1 の採用結果を固定Revisionで参照。Git commit / patch / test report を Asset の参照またはスナップショットとして扱い、結果の再現と比較を可能にする。既存の稼働ツリーと変更用ツリーを分離する。

## Mission 3 — Workflowの構造化

作成、検証、レビューなどのTaskを、複数の依存関係を持つ構造に拡張する。Taskを追加・変更した履歴を追跡し、依存先が完了していないTaskを動かさない。

## Mission 4 — Mission提案とHuman Inbox

自律発見した仕事を agent origin / pending で登録する。承認されたものだけを実行可能にし、相談、リソース枠外の要求、成果確認をInboxで扱う。

## Mission 5 — 安全な自己更新

独立した checkout で改善→テスト→レビュー→承認→セーブと停止→新バージョン起動→確認→必要ならロールバック。実行・状態管理部分と更新対象を分離する。現在のバージョンでは自動切替・マイグレーションを行わない。

上記は候補であり、最初のレビューで順序を変えてよい。
