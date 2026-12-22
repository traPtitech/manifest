# サービスのイメージ更新

サービス側の公開 workflow が成功すると、そのリポジトリの `main` 上で動く `workflow_run` が [update-images.yaml](../workflows/update-images.yaml) を呼びます。受け付ける入力は公開したタグ1つです。呼び出し元のリポジトリ名、数値 ID、公開 workflow のパスから [登録表](services.json) の項目を決めます。呼び出し元は更新先やイメージ名を指定できません。

- 開発環境では、登録した固定タグの最新 digest を公開 GHCR で照合し、変わったファイルだけを更新します。
- 本番では、安定版タグが公開元のコミットを指すこと、全イメージが公開済みであること、現在より新しいバージョンであることを確認します。タグは `v1.2.3` または `1.2.3` 形式です。全イメージを同じタグに揃えます。

差分があるときだけ、専用 GitHub App `trap-manifest-updater` が `main` に直接1コミットを作成します。更新用の PR は作成しません。Argo CD が `main` を同期します。[コミット履歴](https://github.com/traPtitech/manifest/commits/main/) からイメージを公開した Actions の実行にたどれます。

## 書き込み権限と検証

- [App のインストール先](https://github.com/organizations/traPtitech/settings/installations/195511458) は `traPtitech/manifest` のみです。Contents の読み書きと Metadata の読み取りを許可し、OIDC で短命のトークンを取得します。秘密鍵や PAT は使いません。
- この App には `main` の [プルリクエスト必須](https://github.com/traPtitech/manifest/settings/rules/26461994) と [重要Actions必須](https://github.com/traPtitech/manifest/settings/rules/26461993) の例外 (`Always allow`) を設定します。ブランチ削除と強制 push の禁止は適用されます。
- 例外は `main` 全体に及びます。OIDC で実行できる workflow を限定し、[固定したコード](update.mjs) が登録表にある通常ファイルの `image` 行だけを書き換えます。公開元のコードや成果物は実行しません。
- GitHub の `createCommitOnBranch` に、登録表と Deployment を読んだコミットを `expectedHeadOid` として指定します。先に別の更新が入った場合は最新の `main` から検証し直します。書き込みは初回を含め最大3回です。

## サービスを追加する

1. [services.json](services.json) に `owner/repository` をキーとして追加します。リポジトリの ID は `gh api repos/owner/repository --jq .id` で確認できます。各項目の意味は下表を参照してください。
2. `node --test .github/image-updates/*.test.mjs` を実行します。登録した Deployment とイメージ名の一致も検証します。`node .github/image-updates/update.mjs renovate` で Renovate の除外対象を確認できます。登録したファイルとイメージの組にだけ適用されます。
3. manifest の PR をマージしてから、サービス側の `main` に呼び出し用 workflow を追加します。実装例は [anke-to の Deploy](https://github.com/traPtitech/anke-to/blob/main/.github/workflows/deploy.yml) です。公開成功を確認し、対象外のバージョンを除きます。古い版の到着が遅れても新版の待機ジョブが取り消されないように、タグごとに待機枠を分けます。呼び出すジョブには `contents: read` と `id-token: write` を付け、`with.tag` にタグを渡します。
4. サービス側の PR をマージする前に、次の手順でそのサービス専用の信頼ポリシーを追加します。新しいサービス用の認証を既存サービスと共有しません。

| 項目              | 意味                                                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `repositoryId`    | 呼び出し元の GitHub リポジトリ ID。名前と ID の両方を照合します。                                                             |
| `publishWorkflow` | イメージを公開した workflow のファイルパス。OIDC に登録する呼び出し側の workflow とは別です。                                 |
| `development`     | 開発環境の `directory` と固定の `tag`。例は `main` や `staging` です。                                                        |
| `production`      | 本番環境の `directory`。開発・本番の片方だけでも登録できます。ディレクトリ名は全サービスで一意にします。                      |
| `images`          | 環境のディレクトリ直下の YAML ファイル名から `ghcr.io/組織/イメージ名` への対応表です。1ファイルにつき1イメージを登録します。 |

## 固定 SHA と OIDC ポリシーを更新する

呼び出し元の `uses` と [App の信頼ポリシー](https://github.com/organizations/traPtitech/settings/apps/trap-manifest-updater/workload_federation_policies) の `job_workflow_ref` は同じ文字列にします。更新処理はその SHA から、登録表と Deployment は manifest の `main` から読みます。登録表だけを変更したとき、既存サービスの SHA 更新は不要です。

1. **manifest 側**で workflow とスクリプトを検証し、レビュー済みの変更をマージします。`git fetch origin main` と `git rev-parse origin/main` で変更を含む40桁の SHA を取得します。
2. **App 側**で旧ポリシーを残し、サービスごとに新ポリシーを追加します。Repository は呼び出し元のリポジトリ、Workflow file はその呼び出し用ファイル (例 `.github/workflows/deploy.yml`)、Branch は `main`、Trigger events は `workflow_run` のみです。追加条件は `runner_environment` が `github-hosted`、`job_workflow_ref` が `traPtitech/manifest/.github/workflows/update-images.yaml@<新しいSHA>` と完全一致するよう設定します。
3. **各サービス側**で `uses` を同じ値に変更し、PR をマージします。[anke-to 側の更新・復旧手順](https://github.com/traPtitech/anke-to/blob/main/docs/deployment.md) も参照してください。
4. **動作確認**として、差分のある開発用の更新で、呼び出し元の Deploy が出力したコミット URL、更新した `image` 行、Argo CD の同期を確認します。差分がない場合は認証を省きます。新 SHA での書き込みが成功し、旧 SHA での実行が終了してから旧ポリシーを削除します。

切り戻す場合は旧ポリシーを有効にしてから、対象サービスの `uses` を旧 SHA に戻します。新 SHA の実行がすべて終了したら不要なポリシーを削除します。

## 更新を止める・復旧する

- 失敗時は呼び出し側の Deploy のログと `main` の履歴を確認します。目的のイメージがコミット済みなら Argo CD の同期を確認します。
- 通信障害など、元の SHA のまま解消できる問題は復旧後に Deploy の全ジョブを再実行します。差分がなければコミットは増えません。
- 呼び出し元のコードや固定 SHA を修正した場合、[過去の実行を再試行](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) しても修正版は使われません。修正後に新しく起動した Deploy で確認します。公開済みの版を個別に反映する場合は、サービスの公開条件、公開元コミット、各イメージのタグと digest を照合し、登録済みの `image` 行だけを通常の PR で更新します。[anke-to の復旧例](https://github.com/traPtitech/anke-to/blob/main/docs/deployment.md#公開済みの安定版を手動で反映する) も参照してください。
- サービスごとに止める場合は呼び出し側の Deploy を無効にして進行中の実行をキャンセルします。全サービスの直接書き込みを止めるには、上記2つのルールから専用 App の例外を外します。
- 反映済みの変更を戻す場合は、自動更新を止めてから対象コミットを `git revert` する通常の PR を作成します。マージ後に Argo CD の同期と稼働中のイメージを確認します。workflow の SHA を戻しても反映済みの Deployment は変わりません。
