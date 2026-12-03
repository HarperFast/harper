---
section: 'Pull Request Previews'
---

### Preview Setup Reports Success Only When Previews Can Run

`harper preview setup` now says that the repository can deploy previews only at the end, once every step finished and, for a public repository, an Actions event policy allows `pull_request_target` for the workflow. After `enable_previews` it says only that the cluster is set up. Before, it printed that the repository could deploy previews before setting the repository variable and the policy, so a public repository whose workflow was not the starter could end with that line while GitHub never started the workflow. Now that run ends with a reminder to create the policy, and a private repository's run that leaves the starter with no credential to fetch each PR ends with how to add one. See [`harper preview setup`](/reference/v5/cli/commands#harper-preview-setup).
