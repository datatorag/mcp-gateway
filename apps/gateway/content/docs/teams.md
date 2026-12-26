---
title: "Teams"
searchTitle: "Teams on One MCP Server, Separate Logins | DataToRAG Docs"
description: "What a DataToRAG team is, how to join one, invite people, or leave, what the owner and admins see of your use, and what stays yours alone."
order: 5.7
section: "general"
faqs:
  - q: Can people on my DataToRAG team use my connected accounts?
    a: >-
      No. A DataToRAG team shares no accounts. Each person connects their own
      Google, Atlassian, or Notion accounts, and a tool call runs only on
      the accounts of the person who made it.
  - q: What can the owner of my DataToRAG team see about me?
    a: >-
      Your name, your sign-in address, your role, the day you joined, and two
      totals for the month: how many tool calls and how many agent runs you made
      since you joined. If you are an admin, they also see the invitations you
      sent that are still waiting. DataToRAG does not show them which tools you
      called, on which accounts, or what a call or a run contained.
  - q: Does joining a DataToRAG team change my plan or my limits?
    a: >-
      No. Your DataToRAG plan, its allowance, and your billing stay your own.
      A team has no plan, and its members do not share an allowance.
  - q: How do I start a team on DataToRAG?
    a: >-
      For now, DataToRAG creates each team and invites its owner. The owner can
      then invite people from the Team page of the dashboard.
---

DataToRAG is an MCP server that connects your agent to Google Workspace, Atlassian, and Notion. A DataToRAG team is a list of the people who use it together. Each person keeps their own login, their own connected accounts, and their own plan, and joining a team changes nothing in your client.

## Join a team from an invitation

An invitation is an email from DataToRAG with a link. The person who invited you can also send you the link.

1. Open the link. The page names the team, who invited you, and what the team will see.
2. Sign in with Google, using the address the invitation was sent to. If you have no DataToRAG account, this creates one.
3. Click the button to join.

A link works once, for {{team.invite.days}} days, and only for the address it was sent to. If you use another address, ask the person who invited you to invite that one.

Once you have joined, **Team** appears in the menu of your dashboard.

## What the people on a team see

| | Everyone on the team | The owner and admins |
|---|---|---|
| Name, sign-in address, role, and the day each person joined | Yes | Yes |
| Tool calls and agent runs, one total of each per person | No | Yes |
| Invitations that are waiting | No | Yes |
| Which tools a person called, on which accounts, or what a call or a run contained | No | No |

The totals are for the current calendar month (UTC) and start from the moment you joined. They count all your tool calls and agent runs from then on, not only work for the team. If you are in two teams, the same call counts in both, and each team counts from when you joined it. When you leave or are removed, the team no longer sees your totals.

## Invite people and manage a team

Open [Team](https://datatorag.com/dashboard/team) in the dashboard. What you can do depends on your role:

| | Owner | Admin | Member |
|---|---|---|---|
| Invite a member, cancel a member's invitation, or remove a member | Yes | Yes | No |
| Invite an admin, cancel an admin's invitation, or remove an admin | Yes | No | No |
| Leave the team | No | Yes | Yes |

After you send an invitation, the page offers the link to copy, in case the email does not arrive. Inviting an address again replaces the link before it.

There is no way to change a role, rename a team, or hand a team to another owner yet. To make a member an admin, the owner removes the member and invites them again as an admin.

## Limits on a team

- A team can have {{team.size}} people. Invitations that are waiting count.
- A team can send {{team.invites.day}} invitations in 24 hours. Canceled ones count.
- One address can get {{team.invites.address}} invitations in 24 hours, from all teams together.

## Leave a team or be removed

A member or an admin can leave at any time with **Leave team**. Whether you leave or are removed, your login, your connected accounts, your plan, and your clients stay as they are. To come back, you need a new invitation.

Removing somebody also cancels the invitations they sent that are still waiting. Leaving does not.

## Related pages

- [Usage & Metrics](/docs/usage): what is recorded for each call, and who can see it.
- [Security and privacy](/docs/security): what is stored, and for how long.
- [Plans and limits](/docs/plans-and-limits): what each person's plan includes.
