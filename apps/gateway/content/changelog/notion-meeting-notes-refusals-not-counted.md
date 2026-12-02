---
title: "A Notion meeting notes query that Notion refuses no longer counts against your plan"
date: "2026-12-01"
tags: ["notion", "usage"]
---

When Notion refuses the query `notion_list_meeting_notes` sends, the call is no longer counted against your plan's allowance, and it is recorded as a fault on our side, not yours. The answer now says which kind of query was refused, such as which date conditions and title filter it carried and how it was sorted, without repeating the dates or the title you gave it.

An end date before the start date is now refused before anything is sent to Notion, with a sentence that says so.

A refusal because the workspace's plan does not include AI meeting notes is unchanged. See the [Notion docs](/docs/notion).
