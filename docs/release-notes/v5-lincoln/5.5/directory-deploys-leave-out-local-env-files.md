---
section: 'Component Deploys'
---

### Directory Deploys Leave Out Local Env Files

`harper deploy` and `harper preview deploy` of a directory now leave `.env.local` and `.env.<name>.local` files, at any depth, out of the package, and print a note naming each one. Tools such as Next.js treat these files as local-only and never deployed, yet load them in production when they are there, so a deploy from a developer's checkout shipped their local settings. `.env` and other env files are deployed as before. An application that loads a `.env.local` with `loadEnv` and relies on deploying it can pass `skip_local_env=false`. Deploys by reference and from a package, and `package_component`, are unchanged. See [`harper deploy`](/reference/v5/cli/commands#harper-deploy).
