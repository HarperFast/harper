# Contributing to Harper Pro

Harper Pro is source-available under the [Elastic License 2.0](LICENSE.md). Harper accepts external contributions to the [Apache-2.0 core](../CONTRIBUTING.md). Pro development is maintained by the Harper team.

Work from the repository root. Install dependencies with `npm ci`, compile both products with `npm run pro:build`, then run `npm run pro:test:unit`. Changes to core and Pro can share one PR and one lockfile. The [Pro development guide](AGENTS.md) covers integration suites and the license boundary.

For backports, set the PR milestone to the earliest stable line that contains `pro/` and should receive the change. The cherry-pick workflow can apply merged-layout changes there. Until the 5.4 cutover, maintain its Pro fixes on that release’s existing line.
