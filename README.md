# manifest

Kubernetes manifestファイル群

mainブランチへの変更は、ArgoCDによって自動的に本番環境へ反映されます。

## 重要: サーバー移行中の運用について

現在、ConoHaのVPSからさくらのVPSへの移行を行っています。

移行中の運用について:

- ConoHaに載せるアプリ
  - `applications/application-set.yaml`で管理
  - さくらに移行したアプリは`exclude: true`を設定
- さくらに載せるアプリ
  - `sakura-applications/application-set.yaml`で管理
  - `sakura-*`のアプリは自動で追加（ConoHaからは除外される）
  - その他は移行次第順次追加

## anke-to のイメージ更新

[anke-to の Deploy](https://github.com/traPtitech/anke-to/blob/main/.github/workflows/deploy.yml) がイメージ公開後に [再利用 workflow](.github/workflows/update-anke-to.yaml) を呼びます。開発環境では GHCR の `main` の digest、本番では手動リリースまたは直接 push した最新の安定版タグを使います。導入前の `v3.6.1` 以前とプレリリースは対象外です。

専用 App `trap-manifest-updater` が `deploy/anke-to-dev` または `deploy/anke-to` から更新 PR を作ります。Validate が成功し、マージ結果が許可したイメージ更新だけと一致した場合にそのコミットを自動承認します。失敗時は Deploy と更新 PR の検査結果を確認し、原因を解消してから Deploy を再実行します。

App のインストール先はこのリポジトリだけです。Contents と Pull requests に書き込みを許可し、[Workload federation](https://github.com/organizations/traPtitech/settings/apps/trap-manifest-updater/workload_federation_policies) で認証します。秘密鍵は使いません。

再利用 workflow や更新処理の変更を反映するときは、`node --test .github/scripts/anke-to.test.mjs` で検査し、レビュー済みコミットの SHA を次の2か所で揃えます。

1. App の信頼ポリシーを追加します。呼び出し元は `traPtitech/anke-to` の `main` の `.github/workflows/deploy.yml`、イベントは `workflow_run` のみ、`runner_environment` は `github-hosted`、`job_workflow_ref` は `traPtitech/manifest/.github/workflows/update-anke-to.yaml@<SHA>` と完全一致させます。
2. anke-to の Deploy の `uses` を同じ SHA に更新します。正常な反映を確認したら旧ポリシーを削除します。

## 開発環境

### セットアップ

1. [mise](https://mise.jdx.dev/)をインストール・シェルで有効化
   - [Getting Started](https://mise.jdx.dev/getting-started.html)を参照
2. `mise run setup`を実行
   - 必要なツール・ファイル群がセットアップされる

### 開発スクリプト

`mise run`の一覧を参照してください。

```shell
# 以下、<dir>未指定時はカレントディレクトリに実行される
# dry-run をつけることで、Secret復号用秘密鍵がなくても実行できる

# セットアップ、最初に1度実行
mise run setup

# <dir>のkustomization.yamlをビルド
mise run dry-run build <dir>

# <dir>のmanifestの正常性を検証 (CIのValidateと同等)
mise run dry-run build <dir> | mise run check

# <dir>のmanifestをmainと比較 (PRコメントのdiffと同等)
mise run dry-run diff-to-old <dir>

# <dir>のmanifestをフォーマット
mise run fmt <dir>
```

### エディタ設定

#### Visual Studio Code

[Kubernetes](https://marketplace.visualstudio.com/items?itemName=ms-kubernetes-tools.vscode-kubernetes-tools)と[YAML](https://marketplace.visualstudio.com/items?itemName=redhat.vscode-yaml)をインストールしてください。

リソースのタイプに応じて補完が効くようになったり、作りたいリソース名（例: `Deployment`、`Service`）を入力するとテンプレートを挿入してくれたりします。

#### IntelliJ IDEA Ultimate

[Kubernetes - IntelliJ IDEs Plugin | Marketplace](https://plugins.jetbrains.com/plugin/10485-kubernetes)

`Languages & Frameworks > Kubernetes` より、CRD定義のURLを追加すると、CRDの補完も効くようになります。

e.g. [https://raw.githubusercontent.com/argoproj/argo-cd/master/manifests/crds/application-crd.yaml](https://raw.githubusercontent.com/argoproj/argo-cd/master/manifests/crds/application-crd.yaml)

## 書き方

各ディレクトリ（アプリ）には `kustomization.yaml` が置いてあり、ここを起点として kustomize によって読み込まれます。
また、各ディレクトリ（アプリ）は `./applications/application-set.yaml` を起点として読み込まれます。

具体的なリソースの書き方は、[Deployments | Kubernetes](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/) のような公式ドキュメントや、既存アプリの書き方を参考にしてください。

### 既存アプリにリソースを追加・削除・編集する場合

1. 編集したいリソースのyamlを追加・削除・編集します。
2. リソースを追加・削除した場合、各ディレクトリの `kustomization.yaml` の `resources` フィールドの更新を忘れないようにすること。

### forward auth を使う場合

`auth` namespace の middleware（`auth-trap-jp-hard` など）をホストの一部のパスにだけ付けるときは、そのホストの `/_oauth/` にも同じ middleware を付けたルートを足してください。
ログインの最後に、各ホストの `/_oauth/ticket` で ticket を受け取るからです。このパスがアプリに届くと、ログインが終わらないうえ、アプリへのリクエストを読める人がそのホストにユーザーとしてログインできてしまいます。

```yaml
- kind: Rule
  match: Host(`app.trap.jp`) && PathPrefix(`/_oauth/`)
  middlewares:
    - name: auth-trap-jp-hard
      namespace: auth
  services:
    - name: app # どの Service でもよい
      port: 80
```

CI の Validate がこれを検査します。検査は、forward auth の middleware を付けたルートのうち、ルールが `Host(...)` だけのものか、`PathPrefix(`/_oauth/`)` を含むものがあるかだけを見ています。ルールの優先度は見ないので、`/_oauth/` に一致する、middleware のないルートを別に書くと、検査を通っても ticket がアプリに届きます。

### アプリ自体を新しく追加する場合

1. 新しくディレクトリを1階層目に作り、リソースを書いていきます。
2. `./新しいディレクトリ名/kustomization.yaml` から書いたリソースを適切に参照します。

## Secretの追加・編集方法

公開鍵暗号方式なので、Secretの追加・値の上書きは誰でも可能です。

Secretは[sops](https://github.com/mozilla/sops#encrypting-using-age)と[age](https://github.com/FiloSottile/age)で暗号化しています。
暗号化されたSecretは[ksops kustomize plugin](https://github.com/viaduct-ai/kustomize-sops#argo-cd-integration-)を通してArgoCDによって読まれます。

### 前準備

上記開発環境セットアップを行ってください。

### 新規Secretの追加

#### 1. Secretを書く

> [!NOTE]
>
> `kustomize.config.k8s.io/needs-hash`により、Secret名にhash suffixが付き、Secretを変更したときにリソースを置き換えることができます。

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: my-secret
  annotations:
    kustomize.config.k8s.io/needs-hash: "true"
stringData:
  my-secret-key: "my-super-secret-value"
```

#### 2. Secretをsopsで暗号化する

ファイルの中身が暗号化されて置き換わります。

```shell
mise run secret-encrypt secret.yaml
# 実行後、secret.yaml は削除され、secret.enc.yaml が生成されます
```

#### 3. `ksops.yaml` から以下のようにファイルを参照する

```yaml
apiVersion: viaduct.ai/v1
kind: ksops
metadata:
  name: ksops
  annotations:
    config.kubernetes.io/function: |
      exec:
        path: ksops

# ここを編集
files:
  - ./secrets/secret.enc.yaml
```

#### 4. 次の行を `kustomization.yaml` に追加する

```yaml
generators:
  - ksops.yaml
```

### 既存Secretの編集

既存Secretの値だけを上書きしたい場合、次のスクリプトで編集できます。

- `mise run secret-set filename key data`
  - filenameにはファイル名
  - keyにはstringData以下のキー名
  - dataには上書きしたいデータ

Secret全体を一旦復号化して編集したい場合は、次のスクリプトで編集できますが、もちろん復号のための鍵が無いとできません。
誤ってコミットすることを防ぐため、ファイルシステム上で復号化はされず、エディター上で編集します。
エディターを閉じると自動的に再度暗号化されます。

- `mise run secret-edit filename`

### 鍵の追加 / 削除方法

当然復号化できる鍵を1つ以上持っていないと（つまりadminでないと）できません。

1. `.sops.yaml` の `age` フィールドの公開鍵一覧(comma-separated)を更新
2. すべてのSecretファイルに対して、`mise run secret-updatekeys filename` を実行
   - `secrets` ディレクトリ以下に存在するので `find . -type f -path '*/secrets/*' | xargs -n 1 mise run secret-updatekeys` とすると楽

NOTE: 鍵を削除する場合、中身は遡って復号化できることに注意
鍵が漏れた場合はSecretの中身も変えないといけません

## Restore from Backup

万が一 master のホストが壊れたなどの理由で、k8sの状態が全部吹き飛んだ場合に、バックアップからから回復する方法です。

現在のリソースをチェック出来る場合はチェック: `$ kubectl get --all-namespaces all`
何も無ければ以下を行い、クラスタの状態をバックアップから回復してください。

このリポジトリの `./backup` 以下に、master ノードの SQLite の状態のバックアップを取るスクリプトが置かれています。
`/var/lib/rancher/k3s/server` 以下を tar.gz として保存し、Google Cloud Storage へバックアップしています。

これから回復するには、 <https://docs.k3s.io/datastore/backup-restore> の手順に従ってください。
tar.gz の中身から `db` ディレクトリと `token` ファイルを取り出し、元の `/var/lib/rancher/k3s/server` 以下に配置したあと、k3s (server) を起動してください。

## Bootstrap

クラスタ自体の構築記録です。
クラスタが吹き飛んだ場合、以下に沿って構築します。

1. Ansibleを実行してk3sクラスタを構築
   - [SysAd/tokyotech.org: traP Infrastructure as Code - tokyotech.org - traP Git](https://git.trap.jp/SysAd/tokyotech.org)
   - master (k3s-server) を構築
   - **バックアップが存在する場合**、この時点で k3s (server) をストップ、上の方法でリストアし、以下のステップは行わないでよい
   - Ansible 内の `k3s_token` の値を書き換える
   - worker (k3s-agent) を構築
2. ArgoCDをインストール
   - `kubectl create ns argocd`
   - `kustomize build ./argocd --enable-alpha-plugins --enable-exec | kubectl apply -n argocd -f -`
     - 心配な場合は、`kustomize build` の結果を一時ファイルに保存したり、`kubectl apply --validate=strict --dry-run=server -n argocd -f -` を代わりに使いDry-runで確かめたりすると良い
3. sopsにより暗号化されたSecretの復号化の準備
   - `age-keygen -o key.txt`
   - Public keyを `.sops.yaml` の該当フィールドに設定
   - `kubectl -n argocd create secret generic age-key --from-file=./key.txt`
     - `./argocd/argocd-repo-server.yaml` から参照されています
   - `rm key.txt`
4. Port forwardしてArgoCDにアクセス
   - `kubectl port-forward svc/argocd-server -n argocd 8124:443`
   - sshしている場合はlocal forward e.g. `ssh -L 8124:localhost:8124 remote-name`
   - localhost:8124 へアクセス
   - Admin password: `kubectl get secret -n argocd argocd-initial-admin-secret -o jsonpath="{.data.password}" | base64 --decode && echo`
5. ArgoCDのUIから `applications` アプリケーションを登録
   - SSH鍵を手元で生成して、公開鍵をGitHubのこのリポジトリ (manifest) に登録
   - 必要な場合は先にknown_hostsを登録 (GitHubのknown_hostsはデフォルトで入っている)
   - URLはSSH形式で、秘密鍵をUIで貼り付けてリポジトリを追加
   - アプリケーションを追加 (path: `applications`)
   - Syncを行う
6. cd.trap.jp にアクセスできるようになるはず
   - ArgoCDアプリケーションがsyncされた後はargocd serviceのポートは443番から80番になるので注意
   - local forwardでのアクセスを続けたい場合は `kubectl port-forward svc/argocd-server -n argocd 8124:80`
