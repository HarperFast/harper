---
section: 'Backups'
---

### A Restore Process Keeps Its Heap Limit Under a NODE_OPTIONS Heap Percentage

A restore or backup verification runs in a separate process whose JavaScript heap is capped at about 1 GB (a 1024 MB old space), so it does not compete with the server for memory. When Harper was started with a heap percentage in `NODE_OPTIONS`, such as `NODE_OPTIONS=--max-old-space-size-percentage=90`, that process inherited the percentage, which overrode its limit and let it grow to the same share of the machine's memory as the server. The process now leaves the heap percentage and debugger flags out of the `NODE_OPTIONS` it inherits, and keeps the rest, such as `--conditions` and `--import` preloads ([harper#5404](https://github.com/HarperFast/harper/issues/5404)).
