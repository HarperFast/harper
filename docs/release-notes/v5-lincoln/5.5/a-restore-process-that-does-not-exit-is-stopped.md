---
section: 'Backups'
---

### A Restore Process That Does Not Exit Is Stopped

A restore or backup verification runs in a separate process, and only one runs on an instance at a time. If that process reported its outcome and then did not exit, it kept that instance-wide slot until its 24-hour deadline, and every other restore and backup verification was refused with 409 meanwhile. Harper now stops such a process 30 seconds after it reports, logging a warning, and then reports the original outcome: the restore's result, its error or its refusal ([harper#PR_NUMBER](https://github.com/HarperFast/harper/pull/PR_NUMBER)).
