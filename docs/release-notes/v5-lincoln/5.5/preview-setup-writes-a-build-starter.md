---
section: 'Pull Request Previews'
---

### Preview Setup Writes a Starter for Applications That Deploy a Build

`harper preview setup write_workflow=true build=true` writes a starter pair for an application that serves what a build makes, such as a prebuilt Next.js app: `preview-build.yaml` builds each same-repository pull request on `pull_request`, with a read-only token, and uploads the application as the artifact `preview-app`, and `preview.yaml` has `HarperFast/deploy-action` deploy that artifact once the build for the PR's head commit succeeds, instead of having the cluster fetch the commit. Setup refuses when a different `preview-build.yaml` is already there, and, for an application whose config runs `@harperfast/nextjs` with `prebuilt: true`, says that `build=true` is needed rather than write the starter that deploys by reference. It creates the Actions event policy for either starter. See [Applications that deploy a build](/reference/v5/cli/commands#applications-that-deploy-a-build).
