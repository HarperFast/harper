---
section: 'Pull Request Previews'
---

### The Starter Preview Workflow Runs HarperFast/deploy-action

From v5.4.3, the workflow `harper preview setup write_workflow=true` writes runs [`HarperFast/deploy-action`](https://github.com/HarperFast/deploy-action), pinned by commit, instead of installing the CLI and running `harper preview deploy` and `drop` itself. The action also tries to keep a PR comment with each preview's URL and to record a GitHub Deployment, and a run still succeeds when GitHub refuses either. Both jobs stay skipped until setup has set `HARPER_PREVIEW_TARGET`. The action refuses an `http://` target other than a loopback address, so setup refuses to write the starter for one. It also takes only a URL with no user or password in it, so when the workflow passes `HARPER_PREVIEW_TARGET` to the action, setup stops, changing nothing, on one that names the cluster otherwise, such as `cluster.example.com:9925`, and prints the command that sets it to the URL. A workflow setup wrote earlier keeps working, and setup never changes an existing file. See [`harper preview setup`](/reference/v5/cli/commands#harper-preview-setup).
