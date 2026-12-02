# Harper documentation source

This directory holds the source of the Harper v5 [reference](https://docs.harper.fast/reference/v5) and the release notes of the open minor release. A PR that changes behavior changes its docs here, in the same PR.

The site itself — theme, the Learn and Fabric sections, the archived v4 reference, older release notes, redirects for old URLs, search and deployment — lives in [HarperFast/documentation](https://github.com/HarperFast/documentation). Its build assembles the published pages from this directory and from [`pro/docs/`](../pro/docs/), and redeploys when what it publishes changes ([when docs publish](#when-docs-publish)).

```
docs/
├── reference/                         → /reference/v5/
│   ├── _redirects.json                (optional) [{ "from": "/reference/v5/old", "to": "/reference/v5/new" }]
│   └── <section>/_category_.json, *.md
└── release-notes/<codename>/<minor>/  → /release-notes/<codename>/<minor>
    ├── _index.md                      title, section order, text above the first section
    └── <change>.md                    one fragment per change
```

## Where a page belongs

Core pages live in `docs/reference/` and Pro pages in `pro/docs/reference/`. A path provided by both directories fails the site build. A core page can render a Pro partial named `_pro-<topic>.md` at the matching relative path:

```mdx
import ProReplicationOperations from './_pro-replication-operations.md';

<ProReplicationOperations />
```

Its headings appear in the page's table of contents, and links to its anchors work as before. Links between pages use relative paths within `reference/` (`../replication/clustering.md`), and `/reference/v5/...` from release notes.

## Release notes

Each change adds its own fragment to the open minor's directory, so PRs do not conflict over one shared file:

```markdown
---
section: Replication
order: 20
---

### Sharding

What changed and what a user needs to do about it, with links to the PR and the reference.
```

`section` is the `##` heading the fragment appears under. `_index.md` lists the order of known sections; a fragment can name a new section, which is placed after the listed ones. Within a section, fragments with an `order` come first, lowest first, then the rest by file name. A fragment without a `###` heading continues the section's opening text (as in Upgrade Notes). At release time the notes are edited as a whole; patch releases are described in GitHub releases, not here.

## Previewing

From a sibling HarperFast/documentation checkout, install dependencies with `npm ci` and select both directories from the same checkout.

```bash
HARPER_DOCS_PATH=../harper HARPER_PRO_DOCS_PATH=../harper/pro npm run dev
```

Use `npm run build` with the same variables to check links as CI does. The `docs-preview` label requests a deployed preview from HarperFast/documentation. Until that site switches its Pro source to the merged checkout, use the local build or CI artifact to review changes to Pro pages.

## When docs publish

Changes to release documentation belong on the release line they describe. Commit related core pages and Pro partials together. For stable versions still published from Harper Pro, corrections to live pages follow the site guide’s `docs/<release>-<n>` tag procedure for that release. The documentation site controls deployment and its published release selection. See [the site publishing guide](https://github.com/HarperFast/documentation/blob/main/CONTRIBUTING.md#reference-and-release-notes-content).

## Reference Section Structure

The Reference section is organized as a flat list of feature-based sections — no deep nesting. Each top-level section corresponds to one Harper feature or subsystem.

### Section Layout

Every section follows this pattern:

```
reference/
└── {feature}/
    ├── overview.md        # General introduction, architecture, concepts
    ├── configuration.md   # Config options specific to this feature (if applicable)
    ├── api.md             # JS/programmatic API reference (if applicable)
    └── operations.md      # Operations API operations for this feature (if applicable)
```

Not every section needs all four files — some features only warrant an `overview.md`. The filenames above are conventions, not requirements.

### Section Order

Sections are ordered in the sidebar by who needs them first:

1. **Data & Application** — Database, Resources, Components
2. **Access & Security** — REST, HTTP, Security, Users & Roles
3. **Setup & Operation** — CLI, Configuration, Operations API
4. **Features** — Logging, Analytics, MQTT, Static Files, Environment Variables, Replication, GraphQL Querying, Studio, Fastify Routes
5. **Legacy** — Deprecated or discouraged features

### Sidebar

The site builds the reference sidebar from the directory tree. Each section directory has a `_category_.json` with its `label`, its `position` and `"className": "reference-category-header"` (compact styling; never `learn-category-header`). Each page orders itself within its section with `sidebar_position` and names its sidebar entry with `sidebar_label` front matter. Positions step by 10, so a page or section from the other product can slot in between without renumbering.

### Legacy Section

Deprecated or discouraged features belong in `reference/legacy/`. Each legacy page should briefly explain what the feature was and direct users to the modern alternative.

---

## Version Annotations

Because the Reference section consolidates all minor versions of a major into one document, features are annotated inline to indicate when they were introduced or changed.

Use the `<VersionBadge>` component. It is registered globally and requires no import in `.md` or `.mdx` files.

```mdx
<VersionBadge version="v4.3.0" />
<VersionBadge type="changed" version="v4.5.0" />
<VersionBadge type="deprecated" version="v4.2.0" />
```

The `type` prop defaults to `"added"`, so the most common case is just `version`. Place the badge on its own line directly below the heading it describes:

**New feature:**

```mdx
## Relationships

<VersionBadge version="v4.3.0" />

The `@relationship` directive allows you to define relationships between tables...
```

**Changed behavior:**

```mdx
## Default Port

<VersionBadge type="changed" version="v4.5.0" />

The default MQTT port changed from 9925 to 9933.
In previous versions of v4, the default was 9925.
```

**Deprecated feature:**

```mdx
## SQL Querying

<VersionBadge type="deprecated" version="v4.2.0" />

SQL is still supported but discouraged. See [Database](../database/overview.md) for modern alternatives.
```

**Stabilized feature:**

```mdx
## Plugin API

{/* Now stable! */}

<VersionBadge type="stable" version="v5.0" />
{/* Was "experimental" */}
<VersionBadge version="v4.6" />

The Plugin API is the primary way to implement additional functionality in Harper.
```

**Configuration option** (inline in a list):

```mdx
- `logger.level` — Log level; _Default_: `"info"` (Added in: v4.1.0)
```

Use `<VersionBadge>` after headings or alongside the specific sentence, list item, or table entry it annotates. Use `<EngineBadge engines="RocksDB" />` the same way when behavior is storage-engine-specific; comma-separated values such as `engines="RocksDB, LMDB"` are supported. Keep adjacent version and engine badges together on one line. For dense prose where a component would interrupt the sentence, plain text such as `(Added in: vX.Y.Z)` is fine.
