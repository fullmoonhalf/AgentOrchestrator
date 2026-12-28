// Match in memory only. CLI messages may contain remote URLs, tokens and account names.
export function classifyFailure(text: string) {
  if (/non-fast-forward|fetch first|would clobber/i.test(text))
    return ["リモート側に未反映の変更があります。", "両方のコミットを比較し、統合方法を確認してください。"];
  if (/protected branch|GH006|GH013|repository rule/i.test(text))
    return ["ブランチ保護またはリポジトリ規則による拒否です。", "対象ブランチの規則と必要なレビューを確認してください。"];
  if (/host key verification failed/i.test(text))
    return ["SSH ホスト鍵を検証できません。", "接続先の正しい指紋と known_hosts を確認してください。"];
  if (/resolve host|resolve hostname|name resolution|no such host|ENOTFOUND/i.test(text))
    return ["接続先を名前解決できません。", "DNS・VPN と origin のホストを確認してください。"];
  if (/timed? ?out|couldn't connect|failed to connect|connection (refused|reset)|error connecting|network is unreachable/i.test(text))
    return ["接続に失敗しました。", "ネットワーク・プロキシ・接続先の稼働状況を確認してください。"];
  if (/certificate|TLS handshake/i.test(text))
    return ["TLS 証明書を検証できません。", "端末時刻と信頼する証明書を確認してください。"];
  if (/repository not found|HTTP 404/i.test(text))
    return ["対象が存在しないか、非公開で参照できません。", "origin とアカウントの読み取り権限を確認してください。"];
  if (/403|permission .*denied to|write access .*not granted/i.test(text))
    return ["アクセスが拒否されました。", "アカウントの権限・組織の SSO・API 制限を確認してください。"];
  if (/401|permission denied|authentication failed|could not read username|not logged|not signed|not authenticated|unauthenticated|invalid token|token .*invalid|bad credentials|gh auth login|unauthorized/i.test(text))
    return ["認証がないか無効です。", "実行ユーザーの CLI ログイン、SSH 鍵、認証管理を確認してください。"];
}
