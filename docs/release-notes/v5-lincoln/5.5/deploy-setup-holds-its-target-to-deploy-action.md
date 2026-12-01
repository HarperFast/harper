---
section: 'Component Deploys'
---

### GitHub Actions Deploy Setup Checks the Target Against deploy-action

From v5.4.3, when the workflow in the checkout passes `HARPER_CLI_TARGET` to [`HarperFast/deploy-action`](https://github.com/HarperFast/deploy-action), `harper deploy setup=true provider=github-actions` holds the target to the action's rules, as `harper preview setup` does. An `http://` target other than a loopback address, or a variable that names the cluster in a form the action refuses, with no scheme or with a user or password in it, stops setup before it creates anything. Before, setup finished and stored a variable the action then refused on every run. Both setup commands also read the workflow as GitHub does: names in any case, properties written `['name']`, and parentheses inside quoted text. An `env` name in another case counts only on a Windows runner, and a job or workflow `env` entry that another step or action could rewrite first is noted as not verified. See [GitHub Actions deploys (OIDC)](/reference/v5/cli/commands#github-actions-deploys-oidc) and [What setup checks in the workflow](/reference/v5/cli/commands#what-setup-checks-in-the-workflow).
