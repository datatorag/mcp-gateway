---
title: "Finding rows by column letter reads the column you named"
date: "2026-12-24"
tags: ["sheets", "tools"]
connector: "google-workspace"
---

`sheets_find_rows` takes a column by its header or by its letter. On a range that did not start at column A, the letter was counted from the start of the range, so D on `Tab!C1:F100` searched column F and could report a value as not found when it was there.

A letter now means the sheet's own column, the same as in `sheets_query`. A letter outside the range is refused, and the refusal names the columns the range covers. Searching by header works as before, and so does a letter inside a range that starts at A.

A few other calls now say what is wrong instead of guessing:

- `sheets_find_rows` refuses a `max_results` below 1, which used to list matching values as not found.
- `sheets_format_table` refuses a `header_rows` that is negative, not a whole number, or more than the rows in the range.
- When Google's query endpoint is down or limiting requests, `sheets_query` says so and that a retry usually works. That call does not count against your plan.
- An email with an invalid character code in its HTML no longer makes the text view of `gmail_read` fail.
