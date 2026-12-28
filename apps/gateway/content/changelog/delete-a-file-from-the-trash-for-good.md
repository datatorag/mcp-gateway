---
title: "Delete a file or folder from the Trash for good"
date: "2026-12-27"
tags: ["drive", "gws-mcp"]
connector: "google-workspace"
---

A new tool, `drive_delete_trashed_file`, deletes one Google Drive file or folder for good. It
works only on an item that is already in the Trash, so deleting takes two steps:
`drive_trash_file` moves the file or folder to the Trash, and `drive_delete_trashed_file` deletes
it from there.

The tool takes the item's ID and `expected_name`, its current name. The name has to match
exactly. When it does not, nothing is deleted, and the answer gives the name the item has, so
your agent can check it is about to delete the right one. An item that is not in the Trash is
refused before its name is checked: nothing is deleted, and the answer names the item and says
to move it to the Trash first.

A trashed folder can be deleted for good too. Outside a shared drive, everything in the folder that you own is deleted
with it. Anything in it that someone else owns is not deleted and stays with its owner. The tool
deletes the item that was moved to the Trash: a file that is in the Trash only because its folder
was trashed is deleted with that folder, not on its own.

Deleting for good cannot be undone from your account. The item does not go back to the Trash. In
a Google Workspace organization, an administrator may be able to recover deleted Drive items for
up to 25 days.

This is also how to end sharing on a trashed file. A file in the Trash keeps its sharing: people
it is shared with can still open it until it is deleted for good. Deleting it for good ends
access for everyone it was shared with.

In a shared drive only a manager can delete a file or folder for good. Anywhere else only its
owner can.

A skill run does not use this tool.
