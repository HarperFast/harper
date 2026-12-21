---
section: 'Configuration'
---

### A Setting Moved Between Configuration Variables Stays Set

A setting moved from `HARPER_SET_CONFIG` or `HARPER_CONFIG` to a lower-precedence configuration variable in one restart stays set. Before, when the first variable was still set without the key, that start ran without the setting and only the next start applied it ([harper#5174](https://github.com/HarperFast/harper/issues/5174)).
