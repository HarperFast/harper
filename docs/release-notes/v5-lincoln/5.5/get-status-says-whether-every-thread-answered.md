---
section: 'Components'
---

### `get_status` says whether every thread answered

`get_status` without an `id` now returns `componentStatusComplete`, which is `false` when a worker thread did not answer within the wait, or the request to the workers failed. `componentStatus` then lacks those threads' statuses, so a monitor can tell a reply that shows a problem has cleared from one that only missed the thread reporting it ([`get_status`](/reference/v5/operations-api/operations#component-status)).
