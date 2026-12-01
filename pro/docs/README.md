# Harper Pro documentation

Put Pro reference pages, shared-page partials and release notes in `pro/docs/`. Core pages live in `docs/`. A change spanning both belongs in one PR. The site assembles the two trees by relative path, so each published page has one source.

Follow the [writing guide](../../docs/AGENTS.md) and [release-note format](../../docs/README.md). From a sibling HarperFast/documentation checkout, install its dependencies and preview both sets of pages together.

```sh
npm ci
HARPER_DOCS_PATH=../harper HARPER_PRO_DOCS_PATH=../harper/pro npm run dev
```
