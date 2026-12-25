---
title: "The Same Three Complaints Keep Showing Up in MCP Threads on Reddit"
excerpt: "Before we built anything for write access, we read the threads. People complain about three things: connectors that won't change existing files, OAuth that eats DIY servers, and write access that sounds reckless. Here's each one, sourced, with what we did about it."
searchTitle: "MCP Write Access to Google Workspace: 3 Reddit Complaints"
searchDescription: "Three complaints that recur in Reddit threads about MCP and Google Workspace: editing existing files, OAuth for DIY servers, and trusting write access."
date: "2026-07-30"
updated: "2026-12-25"
updatedNote: "December 25, 2026: a skill run now waits for your approval before a step that sends to someone other than you, such as an email to an address that is not yours, a calendar invitation, a file share, or a comment. The sentence that said a skill runs its writes without stopping is changed to say so. November 25, 2026: Problem 1 now opens with what Anthropic's help page says today, that Claude's Google connectors create and edit Docs, Sheets, and Slides files, and the sentences that said a Slides deck arrives blank and Drive cannot change a file are marked as true when written. The line that we called the Calendar comparison feature parity is corrected, because that post withdrew the claim. The claim that the Sheets and Docs connectors lack a filtered query and a second account is removed, since Anthropic's page says nothing either way. The vote counts on the two r/mcp threads about OAuth are removed, because Reddit would not load for a re-check and the counts move. November 17, 2026: two corrections. Spreadsheets did not have a connector of their own when this was written; since October 2026 Claude has Sheets and Docs connectors that edit in place (enumerated 15 October 2026), so that paragraph now says so. And the approval-gate paragraph said every write waits for approval; that is true of a turn in our hosted agent, but a skill you start yourself runs its writes without stopping, and from your own client the approval prompt is that client's. October 9: Problem 1 said the Gmail connector's draft never sends, never replies in-thread and cannot be deleted. All three are out of date. The connector has sent, replied and forwarded since August 2026, and it deletes drafts. That sentence is rewritten; the Slides and Drive half of the paragraph still holds. Earlier, August 7: Anthropic's Gmail connector has since gained labelling, marking read, and archiving, so Problem 1 is rewritten around what the connector's tool list actually shows. The scope-based reasoning is gone from the post, and the method note now says why."
author: "Manuel Yang"
category: "Research"
coverImage: "/blog/reddit-mcp-write-access-cover.png"
tags: ["mcp", "reddit", "google-workspace", "oauth", "security", "write-access"]
---

Before we spent a dollar promoting write access, we spent a couple of weeks reading Reddit. Not for validation. We wanted to know what people actually type into a thread at 11pm when their AI-to-Google-Workspace setup fails them.

It turns out the complaints cluster. Three problems, over and over, in r/ClaudeAI and r/mcp. This post walks through each one with the receipts, and what we built in response. If you want the claim-by-claim comparisons instead, those are separate posts and I'll link them as we go.

One note on method before we start. Reddit is evidence of what people struggle with. It is not evidence of what a product can or can't do today. Every quote below was captured from the live thread in late July 2026, and every capability claim traces to our published comparisons or to a test we ran ourselves, not to a forum post. Vote counts are as of capture. Connectors change; frustration threads stay up forever.

A second note on method, added a week after publishing. Every claim here about someone else's connector is made against its enumerated tool list on a stated date, never against the OAuth scopes sitting behind it. A scope is inferred from the outside and moves without an announcement, and we've watched a granted scope and an available tool disagree in both directions on the same connector. This post originally explained one Gmail limit by naming a missing scope. That limit is gone now, and the reasoning was the wrong basis even while the conclusion was right.

## Problem 1: the native connectors stop one verb short

*Most of this section is history now. As of November 25, 2026, [Anthropic's help page](https://support.claude.com/en/articles/10166901-use-google-workspace-connectors) says Claude's Google connectors send, reply to, and forward email, and create and edit Google Docs, Sheets, and Slides files. What follows is what people were writing in July 2026, and what was true of the connectors then.*

Here's the line that started this whole project for us, from an r/ClaudeAI thread titled ["We need more Google Workspace Connectors (MCP)"](https://www.reddit.com/r/ClaudeAI/comments/1r9vcoc/we_need_more_google_workspace_connectors_mcp/):

> "I can read my emails but not create one. I can read my Calendar events but no update/created available."

The second half of that quote is out of date, and it's worth saying so plainly: Claude's native Calendar connector now creates, updates, and deletes events. We wrote up [the Calendar comparison](/blog/claude-google-calendar-vs-datatorag-multi-account) ourselves. It once called this feature parity and no longer does: Anthropic's help page lists recurring meetings as of November 25, 2026, and ours does not create them. If someone quotes that thread at you as proof Claude can't touch your calendar, they're wrong.

Gmail and Drive are a different story, and the precise line matters: both connectors can create new things. The Gmail connector drafts emails into your Drafts folder, and the Drive connector can create new files, including a real Slides presentation at a real URL. Where Drive stops is one verb past that. Gmail no longer stops there: when this post was written the connector that wrote a draft had no send tool, no reply tool and no way to delete the draft, and it has since gained all three, so that half of the complaint is closed. When this was written, the Slides deck arrived with one blank slide and no way to put anything on it, and nothing native changed what was inside a file you already had. Neither is true as of November 25, 2026: Anthropic's help page says Claude creates and edits Docs, Sheets, and Slides files through connectors separate from Drive, and the one Slides limit it lists is that Claude cannot add charts.

Gmail labels now, and that's worth flagging because this post said otherwise in July. Anthropic added the labeling tools since, which also means marking read and archiving. [The Gmail comparison](/blog/claude-gmail-connector-vs-datatorag-send-reply) carries the current table and the date we last enumerated the surface.

When this post was written, spreadsheets had no connector of their own and came through Drive. Since October 2026 Claude has Sheets and Docs connectors that edit in place, and as of November 25, 2026 Anthropic's help page lists a Slides connector with them. In ["When will we get a google sheets MCP?"](https://www.reddit.com/r/ClaudeAI/comments/1sha5th/when_will_we_get_a_google_sheets_mcp/), a commenter pasted the answer Claude itself had given them:

> "The Drive connector you have only does file-level stuff (read, copy, metadata), so anything cell-level falls back to Apps Script or the Sheets API, which is why it spirals."

We verified that ourselves rather than taking a pasted answer's word for it. On July 26 we asked Claude, with the Drive connector, to update a cell in an existing sheet. It enumerated its own tool list and told us the capability wasn't there. When the product states its own limitation, you don't need a forum post.

So the first thing write access has to mean is verbs that change existing things, named exactly what they do: `sheets_append`, `sheets_update`, `docs_batch_update`, `gmail_send`, `gmail_reply`, `gmail_forward`. The [Drive and Docs comparison](/blog/claude-google-drive-vs-datatorag-editing) has the full table.

## Problem 2: so people build their own server, and OAuth eats them

The obvious response to a connector that wouldn't change your files was "fine, I'll run my own MCP server." The r/mcp archive is a graveyard of what happens next.

["Auth was a pain when building MCP servers"](https://www.reddit.com/r/mcp/comments/1ojhgsk/auth_was_a_pain_when_building_mcp_servers_so_we/) is one thread. ["How are you handling OAuth when running MCP servers remotely?"](https://www.reddit.com/r/mcp/comments/1mw09b5/how_are_you_handling_oauth_when_running_mcp/) is another on the same wound. From that post:

> "Token rotation and secure storage are unclear… For teams, it feels messy to share or rotate creds across multiple dev environments."

That matches our experience exactly. Google's OAuth is manageable for one developer on one laptop. It gets ugly at "my cofounder needs this too" and genuinely hard at "the token expired over the weekend and nobody noticed until the Monday report didn't run." We wrote about [the refresh-token part of this](/blog/oauth-refresh-tokens) after hitting it ourselves.

The comment that stopped me mid-scroll, though, was a reply in that same thread endorsing our entire category without knowing we exist:

> "Gateway pattern > per-client chaos. We terminate OAuth at a tiny MCP gateway…"

That's the product. One hosted URL, OAuth terminated at the gateway, tokens stored and refreshed server-side, [multiple Google accounts under one endpoint](/blog/how-we-built-multi-account-for-mcp). And because it's a remote MCP server rather than a process on your machine, it works from the Claude phone app. Your local server doesn't follow you to the grocery store.

If you're evaluating the hosted-gateway category more broadly, [our Composio comparison](/blog/composio-alternative) is the deepest thing we've written on it.

## Problem 3: giving an AI write access sounds reckless, and the data agrees

I put this one last on purpose. It's the objection that has to be answered before anyone should let a model near `gmail_send`, and the skeptics have real numbers on their side.

A widely shared r/mcp post titled ["MCP security is the elephant in the room – what we learned from analyzing 100+ public MCP servers"](https://www.reddit.com/r/mcp/comments/1np6euu/mcp_security_is_the_elephant_in_the_room_what_we/) (135 points, 29 comments at capture) found:

> "[Unrestricted command execution] appears in 40%+ of MCP servers we analyzed. It's basically giving AI systems root access to your infrastructure."

Forty percent. The default failure mode of this ecosystem is a server that will run arbitrary shell commands because that was the easiest thing to build.

Our answer has three parts, and none of them is "trust the model."

First, there is no shell. The gateway exposes named tools against specific APIs. Nothing executes code: no `run_command`, no eval, no arbitrary code path for a prompt injection to reach.

Second, in our hosted agent every write goes through an approval gate. Before `gmail_send` or `sheets_update` or any other mutating tool executes, you see what's about to happen and you click approve or deny. Reads flow; writes wait. A skill you start yourself runs its writes on your own data without stopping, since starting it is the approval, and waits for your approval before a step that sends to someone other than you, such as an email to an address that is not yours, a calendar invitation, a file share, or a comment. From your own client the approval prompt is that client's.

Third, and this is the part I'm most proud of as of late July 2026: the gate fails closed. A tool the classifier doesn't positively recognize as a read is treated as a write and prompts for approval. A new tool with a verb nobody anticipated can't slip past silently. The unknown defaults to "ask."

That's what earns write access. Not confidence. Structure.

## Where this leaves you

If your complaint is Problem 1, the fix takes about two minutes: [connect your account](/docs/getting-started) and the write verbs are just there. If you're mid-way through Problem 2, I'd genuinely read the [OAuth post](/blog/oauth-refresh-tokens) before sinking another weekend into token storage. And if Problem 3 is the reason you've held back, that skepticism is correct, and it's exactly the constraint we designed the approval gate around.

The three comparison posts carry the detailed tables: [Gmail](/blog/claude-gmail-connector-vs-datatorag-send-reply), [Calendar](/blog/claude-google-calendar-vs-datatorag-multi-account), [Drive and Docs](/blog/claude-google-drive-vs-datatorag-editing). Reddit told us where it hurts. Those posts show the fix, claim by claim.
