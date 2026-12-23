---
title: "Updating a contact keeps the rest of it"
date: "2026-12-23"
tags: ["contacts", "tasks", "tools"]
connector: "google-workspace"
---

`contacts_update` could erase details it was not asked to change. A new job title cleared the company, and a new email address or phone number removed every other one the contact had. A new name dropped the prefix, middle name, and suffix.

It now changes only what you give it:

- A title or a company changes that one detail, and the rest of the organization stays.
- An email or a phone number replaces the first one, keeps its label, and leaves the others.
- A name sets the first and last name. A stored prefix, middle name, or suffix stays.
- A call that names nothing to change is refused.

Long lists can now be read to the end. `contacts_list`, `tasks_list`, and `tasks_list_tasks` take a `page_token`, which is the `nextPageToken` of the answer before, and the two task tools take `max_results`.

`tasks_create` also refuses a blank title for a single task, as it already did for several. Google would have stored a task with no name.
