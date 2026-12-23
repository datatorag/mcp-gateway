---
title: "Tasks"
searchTitle: "Google Tasks MCP Server | DataToRAG Docs"
description: "Let your agent list, create, update, complete, and delete Google Tasks through the DataToRAG MCP server, across a personal and a work account."
order: 8
section: "connectors"
connector: "google-workspace"
faqs:
  - q: How does DataToRAG target a specific Google Tasks list?
    a: >-
      By its ID. One tool lists the account's task lists, such as My Tasks, Work
      or Personal, along with the IDs that the other Tasks tools take.
  - q: Can it mark a task complete?
    a: >-
      Yes. The Google Tasks tools create a task with a title, notes and an
      optional due date, update those fields, mark a task completed, and delete
      it.
  - q: What does listing tasks actually return?
    a: >-
      Titles, completion status, due dates and notes. Listing the tasks in one
      Google Tasks list returns each task with those fields, which is enough to
      answer what is due without a second call.
  - q: Can it work across a personal and a work account?
    a: >-
      Yes. Every tool on this page takes an optional account argument naming the
      connected Google account to act on, and omitting it uses the default
      account, so your agent can read from one account and write to the other
      in the same turn.
---

DataToRAG is an MCP server whose Google Tasks tools let an agent manage your tasks: listing task lists, creating items, marking them complete, and organizing your to-dos.

## Google Tasks tools

| Tool | Description |
|------|-------------|
| `tasks_list` | List the account's task lists (e.g. "My Tasks", "Work", "Personal") and their IDs, which the other tools take |
| `tasks_create_tasklist` | Create a new task list, for a workflow that needs its own list |
| `tasks_list_tasks` | List the tasks in one task list, with titles, completion status, due dates, and notes, 20 a page by default and up to 100 with `max_results`. When there are more, the answer has a `nextPageToken`, and `page_token` reads the next page |
| `tasks_create` | Create a task with title, notes and optional due date, or many tasks in one call (`tasks: [...]`), with one outcome per task |
| `tasks_update` | Update a task's title, notes, or due date |
| `tasks_complete` | Mark a task as completed |
| `tasks_delete` | Delete a task |

## Scopes the Google Tasks tools need

- `https://www.googleapis.com/auth/tasks`

## Using Google Tasks on more than one account

Every tool on this page takes an optional `account` argument: the email address
of the connected Google account to act on. Omit it and the default account is
used. Connect a personal and a work account and your agent can read from
one and write to the other in the same turn, without you switching profiles.

## Example prompts for Google Tasks

- "Show me all tasks in my Work list that are due this week"
- "Create a task to review the Q2 budget by Friday"
- "Mark the 'Send invoice' task as complete"
- "Add three tasks to my Personal list: buy groceries, call dentist, renew passport"
