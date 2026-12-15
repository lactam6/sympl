# Sympl の作業指針

パネル、タブ、選択できる一覧、切り替えアニメーションを設計・実装・レビューするときは、作業前に [UIルール](UI_RULES.md) を読む。画面固有の仕様は呼び出し元で確認し、完了前に該当する操作を実際の画面で検証する。

## Git の運用

- ローカルの `main` は本家 `origin/main`（`lactam6/sympl:main`）に合わせる。開発は `localdev` で行い、PR ごとの作業ブランチは作らない。
- 自分のフォークの `main` を更新するときは、`localdev` を `DTMER2/main` に push する（`git push DTMER2 localdev:main`）。
- 本家への PR は、手元の `localdev` の先頭をフォークの `localdev` に push し（`git push DTMER2 localdev:localdev`）、`DTMER2:localdev` から `lactam6/sympl:main` に送る。同じ PR への追加修正も、この `localdev` に積んで push する。
