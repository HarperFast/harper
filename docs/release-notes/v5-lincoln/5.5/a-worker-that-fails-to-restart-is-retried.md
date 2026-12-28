---
section: Bug Fixes
---

### A Worker Thread That Fails to Restart Is Retried

When a worker thread exited unexpectedly and starting its replacement threw (for example, because the process briefly could not create another thread), the slot stayed empty until the process was restarted. Harper now retries that start with backoff, and each failed attempt counts toward the existing limit of 50 unexpected restarts, which a worker and its replacements share, after which `threads.restart-limit` is raised as before. A worker that throws while it is still being set up is stopped before the next attempt, so a slot never holds two workers; if it does not exit within the thread termination timeout, Harper raises a `threads.recycle-stuck` status until it does. See [harper#5189](https://github.com/HarperFast/harper/issues/5189).
