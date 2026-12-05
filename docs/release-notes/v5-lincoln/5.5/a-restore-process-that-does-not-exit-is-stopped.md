---
section: 'Backups'
---

### A Restore Process That Does Not Exit Is Stopped

On a running server, a restore and a backup verification each run their work in a separate process, and only one such process runs on an instance at a time. If that process reported its outcome and then did not exit, it kept that instance-wide slot until its 24-hour deadline, and every other restore and backup verification was refused with 409 meanwhile. Harper now stops such a process 30 seconds after it reports, logging a warning, and goes on with what it reported: a restore whose process reported success continues to its remaining publication steps, and an error or refusal is returned as before ([harper#PR_NUMBER](https://github.com/HarperFast/harper/pull/PR_NUMBER)).
