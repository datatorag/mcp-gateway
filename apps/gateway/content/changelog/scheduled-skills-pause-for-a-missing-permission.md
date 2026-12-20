---
title: "Scheduled skills pause when a connection is missing a permission"
date: "2026-12-21"
tags: ["skills", "connections"]
---

When a scheduled skill needed access that its connection did not include, for example Gmail on a
Google account connected without it, every run failed the same way and the schedule kept running.
Now the schedule pauses after the first such run and asks you to grant the access.

The email about the run names the access the skill needs and links the page where you grant it, and
your Skills page shows the schedule as paused until then. Grant the access, then resume the
schedule.
