---
title: "Scheduled skills pause when a connection is missing a permission"
date: "2026-12-21"
tags: ["skills", "connections"]
---

When a scheduled skill needed access that its connection did not include, for example Gmail on a
Google account connected without it, every run failed the same way and the schedule kept running.
Now, when a run can't get that access from any of your connected accounts, the schedule pauses and
asks you to grant it.

The email about the run names the account, the access it is missing, and the page where you grant
it, and your Skills page shows the schedule as paused until then. Grant the access, then resume the
schedule.

If the run got that access from another of your connected accounts, nothing is paused, and the
run's email says which account is missing it.
