---
title: "Tool calls now record the names of their arguments"
date: "2026-12-01"
tags: ["usage", "privacy"]
---

The usage record of a tool call, and the event we send to our analytics provider, now include
the names of the arguments the call passed, such as `account,max_results,query`, and never
their values. A name the tool does not declare is recorded too, because it explains why a call was
refused. A name that does not look like a name, such as an email address, is only counted.

The [privacy policy](/privacy) and the [security page](/docs/security) now say this.
