---
title: "Notion meeting notes: a workspace without the plan is told so again"
date: "2026-12-04"
tags: ["notion"]
---

Notion changed the wording of its answer when a workspace's plan does not include meeting notes in its API. Since then, `notion_list_meeting_notes` read that answer as a fault in the query it sent: the call said the connector's query was refused, and it was recorded as our fault rather than as the workspace's plan.

The tool now recognizes the plan answer by what it says, not by the product name Notion uses in it, so the call says the workspace's plan does not include API access to meeting notes, as it did before, and Notion's own words follow. A refusal that is not about the plan is still reported as a fault in the query. See the [Notion docs](/docs/notion).
