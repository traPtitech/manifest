# サービスのイメージ更新

サービス側の公開 workflow が成功すると、そのリポジトリの `main` 上で動く `workflow_run` が [update-images.yaml](../workflows/update-images.yaml) を呼びます。受け付ける入力は公開したタグ1つです。呼び出し元のリポジトリ名、数値 ID、公開 workflow のパスから [登録表](services.json) の項目を決めます。更新先、イメージ名、PR ブランチはサービス側から指定できません。

- 開発環境では、登録した固定タグの最新 digest を公開 GHCR で照合し、変わったファイルだけを更新します。
- 本番では、安定版タグが公開元のコミットを指すこと、全イメージが公開済みであること、現在より新しいバージョンであることを確認します。タグは `v1.2.3` または `1.2.3` 形式です。すべてを1件の PR で更新します。

更新用の GitHub App は `trap-manifest-updater` です。インストール先は `traPtitech/manifest` のみで、Contents と Pull requests の読み書き、Metadata の読み取りを許可します。App の秘密鍵や PAT は使いません。差分があるときだけ OIDC で短命のトークンを取得します。

## サービスを追加する

1. [services.json](services.json) に `owner/repository` をキーとして追加します。リポジトリの ID は `gh api repos/owner/repository --jq .id` で確認できます。各項目の意味は下表を参照してください。
2. `node --test .github/image-updates/*.test.mjs` を実行します。登録した Deployment とイメージ名の一致も検証します。`node .github/image-updates/update.mjs renovate` で Renovate の除外対象を確認できます。登録したファイルとイメージの組にだけ適用されます。
3. manifest の PR をマージしてから、サービス側の `main` に呼び出し用 workflow を追加します。実装例は [anke-to の Deploy](https://github.com/traPtitech/anke-to/blob/main/.github/workflows/deploy.yml) です。公開成功を確認し、対象外のバージョンを除いてから環境ごとのキューに入れます。呼び出すジョブには `contents: read` と `id-token: write` を付け、`with.tag` にタグを渡します。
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
4. **動作確認**として、開発用イメージに差分がある実行で `deploy/<directory>` の PR 作成、Validate、自動承認、マージを確認します。旧 SHA での実行が終了してから旧ポリシーを削除します。差分がない実行では認証は確認できません。

切り戻す場合は旧ポリシーを有効にしてから、対象サービスの `uses` を旧 SHA に戻します。新 SHA の実行がすべて終了したら不要なポリシーを削除します。

## 自動承認に失敗したとき

[Validate](../workflows/validate.yaml) は専用 App の PR だけを対象に、base で期待する変更を生成し、GitHub のマージ結果のツリー全体と照合します。別サービスのファイル、イメージ以外の変更、未公開のイメージがある場合は承認しません。公開元の実行ログ、登録表、PR の差分を確認し、原因を解消してからサービス側の Deploy を再実行します。
