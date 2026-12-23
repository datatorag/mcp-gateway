---
title: "Tool errors no longer show internal detail"
date: "2026-12-21"
tags: ["gateway"]
---

When something failed inside DataToRAG during a tool call, the error could include internal detail
such as a database address or a file path. It now says only that something went wrong, and the
detail stays in our logs. Errors from the service itself, such as a missing file or a permission
problem, are unchanged.
