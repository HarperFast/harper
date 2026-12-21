---
section: 'Backups'
---

### A Restore Process Keeps Its Heap Limit Under a NODE_OPTIONS Heap Percentage

Each restore, and each backup verification run through the operations API, runs in a separate process whose V8 old space is limited to 1024 MB, so it does not compete with the server for memory. When Harper was started with a heap percentage in `NODE_OPTIONS`, such as `NODE_OPTIONS=--max-old-space-size-percentage=90`, the process inherited the percentage, which overrode its limit and let it grow to the same share of the machine's memory as the server. The process now leaves the heap percentage and debugger flags out of the `NODE_OPTIONS` it inherits, and keeps the rest, such as `--conditions` and `--import` preloads ([harper#5404](https://github.com/HarperFast/harper/issues/5404)).
