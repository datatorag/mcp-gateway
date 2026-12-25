/**
 * Lifecycle scenarios, one per service (SCRUM-303, revision 4).
 *
 * A tier said how EXPENSIVE a case was. It never said what the case was
 * for, so a red tier 2 named a number and a service and left the reader to
 * work out which step of which flow had broken.
 *
 * A scenario is the sequence a real user runs end to end, and every tool
 * the service ships is a step in it. Three things follow:
 *
 *  - a failure names the STEP, so the report reads "the doc was created and
 *    written and the read back came home empty" rather than "D4 failed";
 *  - `uncovered` stops meaning "nobody wrote a case" and starts meaning
 *    "the lifecycle forgot a tool", which is a claim about the product
 *    rather than about us;
 *  - somebody who does not read the suite can review it, because a scenario
 *    is just the flow.
 *
 * THE ORDER OF `steps` IS THE ORDER THEY RUN. It lives here rather than as
 * a number on each case, so the lifecycle is readable in one place and
 * cannot be reordered by editing a file nobody opened. `scenarios.test.ts`
 * asserts that every case belongs to exactly one scenario and that every id
 * named here exists, so the two cannot drift.
 *
 * NOTHING IS DISCARDED, and the regroup happens one scenario per commit.
 * Each of the 54 ported cases becomes a step, carrying its guards with it;
 * a guard is a step with an assertion, not a case of its own. Until the
 * move finishes, what is placed here and what is still in
 * `REGROUP_PENDING` below together are the whole suite, and the invariants
 * assert exactly that rather than trusting this comment.
 */

export const SCENARIO_KEYS = [
  "gateway",
  "sheets",
  "gmail",
  "docs",
  "drive",
  "calendar",
  "jira",
  "tasks",
  "contacts",
  "slides",
  "confluence",
  "skills",
  "notion",
  "brevo",
  "slack",
  "posthog",
] as const;

export type ScenarioKey = (typeof SCENARIO_KEYS)[number];

export type Scenario = {
  key: ScenarioKey;
  /** What the lifecycle IS, in the words a reviewer would use. */
  title: string;
  /**
   * True only where the scenario actually puts mail in someone's inbox.
   *
   * It drives the confirmation the UI shows, and it is deliberately ONE
   * scenario rather than a whole tier: the old dialog warned about sending
   * mail on runs that sent none, which is how a warning stops being read.
   *
   * Gmail is the only one today. It stops being the only one the moment
   * another scenario gains an attendee, a share or a comment step, and the
   * flag is per scenario so that change is a one-line fact rather than a
   * rethink.
   */
  sendsMail?: boolean;
  /** Case ids, IN THE ORDER THEY RUN. */
  steps: string[];
};

/**
 * ORDER MATTERS HERE TOO. Gateway leads because it is the handshake and the
 * registry agreement: when it is red, a later red is likely a consequence
 * of it rather than a finding of its own, so it is the one to read first.
 * The rest are in a deliberate order, not an alphabetical one. The basis
 * for it is recorded outside this repository, which is public.
 */
export const SCENARIOS: Scenario[] = [
  {
    key: "gateway",
    title: "the front door, the registry agreement, and the guards that are not a service",
    steps: [
      "A1", // health answers ok
      "A2", // a client completes a handshake and a tool answers
      "A3", // tools/list fits the per-identity formula
      "A4", // plugin, registry and served list agree by name
      "A5", // health reports the analytics guard
      "R1", // the /mcp front door over real HTTP
      "B1", // a stored token authenticates a call to each provider
      "B2", // the same tool answers differently for two accounts
      "GW1", // the connected accounts built-in answers for this identity
      "GW2", // the connect built-in reports this identity and makes no link for what is connected
      "E5", // read-only annotations match the names
      "E8", // the served schema carries the registry's parameters
      "F1", // a write prompts for approval and a reviewed read does not
      "F2", // tools needing an unapproved scope are absent
      "F7", // a bearer that is not an OAuth access token is refused with a usable challenge
      "R2", // a non-admin can neither see nor call the runner's tools
      "G1", // a read against something that does not exist names the cause
      "G2", // a missing or unknown argument is refused by the gateway, by name
    ],
  },
  {
    key: "sheets",
    title: "create a spreadsheet, work in it, and take it away again",
    steps: [
      /* THE WRITE PATH RUNS ON A SPREADSHEET THIS SCENARIO CREATES, and the
       * standing fixture sheet is read-only (HQ, 2026-09-21). Every writer
       * used to work in the fixture's scratch tab, so a cleanup that failed
       * halfway damaged the artefact the read steps below, and two other
       * scenarios, depend on. SH1 opens it and SH5 closes it; the steps
       * between declare `needs: ["SH1"]`, so a failed create skips them
       * with a reason instead of failing each one separately against a
       * spreadsheet that does not exist. */
      "SH1", // create the spreadsheet this lifecycle works in
      "NF3", // a spreadsheet id sheets cannot find is refused naming the id and the account
      "D7", //  add a tab, and it answers with a real sheet id
      "D1", //  append a row, read it back, clear it
      "E3", //  values beginning = and + are stored as text
      "E4", //  the default mode types 007 as 7 and keeps a plus; RAW keeps both
      "D2", //  update a cell and read the change back
      "SH2", // a batch applies both requests and replies in order
      "SH3", // format a table: header frozen, values untouched
      "D14", // a bold background reads back, and clears again
      "SH6", // the tabs, ids and sizes agree with the API, and no cell comes back
      "SH7", // a copied tab is a new tab that carries the source's values
      "SH4", // a renamed tab drops its old name
      /* The read guards, which stay on the STANDING FIXTURE. They are about
       * values and shapes that only exist on a sheet nobody rewrites. */
      "C1", //  the fixture sheet reads back its exact control values
      "E11", // a range naming a missing tab names the tabs that do exist
      "E17", // many ranges answer in request order, duplicates and all
      "E18", // a query over a missing tab is refused, naming the tabs that exist
      "E19", // find_rows takes query as one value and says it read it as values
      "C12", // a query returns rows and refuses a column out of range
      "SH5", // delete the spreadsheet, and prove it is gone from Drive
    ],
  },
  {
    key: "gmail",
    title: "label it, draft it, send it, read it, reply, forward, file the attachment",
    /* THE ONLY SCENARIO THAT PUTS MAIL IN SOMEBODY'S INBOX, so it is the
     * only one whose confirmation says so. A tier-wide warning fired on
     * runs that sent nothing, which is how a warning stops being read.
     * Every send goes to the reader mailbox we own, carries the smoke
     * prefix and this run's stamp, and is trashed by `trashOwnMessage`,
     * which refuses any message whose subject does not carry that stamp. */
    sendsMail: true,
    steps: [
      /* Labels first: they are the cheapest thing to create and the only
       * part of this lifecycle that touches nothing else. */
      "E1", //  creating a label answers with its id, and it is removed again
      "GM1", // a renamed label drops its old name
      "GM22", // a label takes a color and visibility, changes color, and an existing one is left as it is
      "E2", //  an account with no filters answers an empty list, not ""
      /* Drafts. D3's never leaves; E15's does, which makes E15 THE FIRST
       * STEP THAT SENDS, because sending a draft is still sending. */
      "D3", //  a draft is created, read back by id, and deleted
      "GM5", // a created draft is listed under its id, and leaves the list when deleted
      "GM24", // a draft reads back by its id in each view, and the drafts list shows its content
      "E15", // a draft is signed once on write and not again on send
      /* THE MESSAGE THE REST OF THE LIFECYCLE IS ABOUT. Four steps below
       * consume it, and they are exactly the ones that declare
       * `needs: ["D10"]`: GM3 and GM4 mark it, D12 replies to it, D13
       * forwards it. The others send their own mail or act on what is already
       * there, so they do not wait for this one. */
      "D10", // a sent message arrives in the reader mailbox with its token
      "E13", // the signature is applied once, in the HTML part only
      "E14", // signature false suppresses it, and the send says so
      "D11", // a sent draft arrives and is gone from drafts
      /* Reading what is now there. */
      "C2", //  search returns a message with its headers populated
      "GM2", // listing is bounded, and a filter that matches nothing is empty
      "GM3", // marking read clears UNREAD, and unread restores it
      "GM4", // mark_read with labels applies only those; with none it clears UNREAD
      "GM6", // untrash takes the Trash label off and trash puts it back
      "GM8", // spam takes a message out of the inbox and not spam brings it back
      "GM9", // a label and a trash on a thread reach every message in it
      "GM21", // spam on a thread GM21 sends for itself reaches every message in it, and not spam brings them back
      "E16", // three messages labelled in one call, and unlabelled together
      /* Answering it. */
      "D12", // a reply lands in the original's thread
      "D13", // a forward carries both the note and the original's token
      "GM10", // the original and its reply read as one thread, oldest to newest
      "GM11", // a message id gmail cannot find is refused naming the id and the mailbox
      "GM12", // a raw thread read names gmail_read_thread, and a raw call no tool covers does not
      /* Addressing (Gmail parity): given recipients on a reply, a forward to
       * several, blind copies, a send into a thread GM18 makes for itself, a
       * reply draft, and a merge. Every message goes between the two fixture
       * mailboxes and is trashed; the drafts are deleted. */
      "GM16", // a reply's To and Cc can be given, and the reply reaches exactly them
      "GM17", // a forward reaches several recipients, one in to and one in cc
      "GM23", // a reply and a forward reach a blind copy without naming it
      "GM18", // a new message sent with a thread id goes into the sender's thread and replies to the recipient's reply
      "GM19", // a reply draft is addressed, titled, threaded, and quoted like a reply
      "GM20", // a draft update can keep the fields it is not given, and still replaces when asked
      /* Search and reading. GM13 is read only; GM15 sends the reader one
       * message of its own to read, and trashes it. */
      "GM13", // a paged search continues with its token, and the ids view reads no message
      "GM15", // an email reads as its HTML, or as text keeping its links
      /* And taking something out of it. */
      "D15", // an attachment saved to Drive matches in size and md5
      "GM7", // an attachment too large to return is described with its size
      /* And out to the user's own disk (SCRUM-420). Read only: no mail is
       * sent, moved or trashed by either step. */
      "FD1", // a download link shows a page, saves once, and the bytes match
      "FD2", // a call carrying a live link is refused and the link cancelled
      "FD10", // a draft carries two files sent as content references beside a Drive file
      "FD11", // an email carries an attachment from another mailbox and a file sent in the call
      "FD17", // a file sent through an upload link is attached to an email draft
    ],
  },
  {
    key: "docs",
    title: "create a document, write it, edit it, read it back, delete it",
    steps: [
      /* D4 and E10 each create and delete their own document, so neither
       * depends on the other and neither touches the fixture doc. */
      "D4", //  created, written, read back, deleted
      "E20", // docs_write takes content as text and says so
      "E10", // nested replaceAllText works; the flat shape is refused
      /* Read guards, on the standing fixture doc. */
      "C5", //  the fixture doc's first line is its control heading
      "NF2", // a document id docs cannot find is refused naming the id and the account
      "E9", //  a partial read returns the slice and says the doc is longer
      /* What a read returns, each on a doc it makes and deletes. */
      "DC1", // a doc's text read returns its table as rows and its link's target, and says complete
      "DC2", // the default read is the top tab, tab reads the second by title, and all reads both
      "DC3", // a header, a footer, and a footnote appear in their sections of the text
      "DC4", // a read of every tab stops at a paragraph and continues where it said, with no gap
    ],
  },
  {
    key: "drive",
    title: "make a folder, copy a file into view, find it, read it",
    steps: [
      "DR1", // a folder is created inside the fixture folder, then removed
      "D9", //  a copy is renamed, found by its new name, and deleted
      "C4", //  search lists the fixture folder and the doc inside it
      "DR2", // reading the fixture doc returns the document's own text
      "DR3", // a file's details place it in its folder, without its content
      "DR4", // a moved file leaves its old folder, and a trashed file reads back trashed
      "DR7", // an Excel file is refused by the Sheets tools with the conversion named, and its converted copy opens
      /* What a read leaves out, and what it cannot read: each makes its own
       * file by content reference and trashes it. */
      "DR8", // an Excel file's read says which tabs and columns it left out
      "DR9", // reading a PDF is an error that names the download route, and it is not counted
      "DR10", // a search cut by its page size says so
      "DR11", // a search names the account whose Drive it searched
      "DR12", // a workbook tab read past the budget continues where it said, with no row twice
      "DR13", // a workbook read names every tab and where its data ends, and reads a hidden tab by name
      /* The delete for good, each step on a file it makes itself. */
      "DR14", // a file that is not in the Trash is not deleted for good
      "DR15", // a trashed file is not deleted for good under a name that is not its own
      "DR16", // a trashed file is deleted for good under its own name, and then cannot be found
      "DR17", // a trashed folder is deleted for good with the file in it, and the file alone is refused
      "DR5", // a shared folder is readable by the reader, and listed as recent
      "FD3", // a Drive file named by drive_file downloads as the bytes Drive stored
      "FD4", // a Doc named by drive_export downloads as a PDF
      "FD5", // a folder, a Doc as a stored file, and a format a Doc cannot take are refused
      "NF1", // a file id drive cannot find is refused naming the id and the account
      "FD6", // a file sent as a content reference lands in Drive as the bytes that were sent
      "FD8", // a download link is refused for a file sent as a content reference
      "FD9", // a content reference over 1 MB is refused, and nothing reaches Drive
      "FD12", // a file sent through an upload link lands in Drive as the bytes that were sent
      "FD14", // an uploaded file goes to one call, and its link takes one file
      "FD15", // a call that carries a live upload link is refused and the link is cancelled
      "FD16", // a file over an upload link's limit is refused, and the link still works
      "FD18", // an upload link opens a page that takes the file, with its script locked to that page
      "DR6", // a Doc in one account's Drive is copied as a PDF into another's
    ],
  },
  {
    key: "calendar",
    title: "put something on the calendar, read it, change it, check the time is taken, remove it",
    steps: [
      /* D5 owns the whole create-list-delete arc on its own event, so it
       * runs first. C3 and CA1 then read the standing fixture, and CA2 and
       * CA3 each create, use and remove an event of their own. */
      "D5", //  a created event is listed, then deleted, and the listing loses it
      "C3", //  the permanent fixture event is listed in its window
      "CA1", // a get by id returns that event, with its control summary
      "CA2", // an update changes what a later get returns
      "CA3", // freebusy is busy where an event was made and free beside it
      "CA4", // the calendar list is compact; a suggested slot leaves once an event takes it
      "CA5", // an answer to an invitation is what the organizer then sees
      // SCRUM-531: the event fields. Each makes, checks and removes its own events.
      "CA6", // a date-only event is all-day, turns timed and back; a listing uses the zone asked for
      "CA7", // a weekly series lists each occurrence with its series; one occurrence or all are reached by id
      "CA8", // adding and removing a guest keeps the others; replacing the list drops them
      "CA9", // a Meet link added later is on the event and reusable; reminders, color, visibility, availability stored
      "CA10", // a Drive file attaches with its own title; an unreadable one is refused with nothing made
      "CA11", // suggested times respect a working day that starts at half past
      "CA12", // a series lists latest to earliest; this and following from the third occurrence leaves two
      "NF5", // an event id calendar cannot find is refused naming the id and the account
    ],
  },
  {
    key: "jira",
    title: "find the board, raise an issue, work it, comment on it, close it out",
    steps: [
      /* The two reads that need nothing created run first, so a failure in
       * them is the connector rather than anything this scenario did. */
      "C7",  // a bounded search returns issues from our own project
      "JR1", // the field catalogue answers with identified fields
      "JR2", // a user search answers with accounts carrying an account id
      "C11", // a created issue is deleted and it is the only thing that changed
      "JR3", // updating a summary changes what a later get returns
      "JR4", // a comment is added, edited and deleted, each seen by a re-read
      "JR5", // an issue transitions to a status the board offered
      "JR6", // the attachment endpoint agrees with the issue
      "JR7", // a delete is refused locally when the key is not a jira key
      /* The file crossing. Both steps take a message that is already in the
       * reader mailbox, so this scenario still sends no mail. */
      "JR8", // an email is attached as its original file, and the issue lists it
      "JR9", // attaching to an issue that does not exist sends nothing to Jira
      "JR10", // one attachment of the standing message is attached by part id
      "JR11", // time logged on an issue is what its worklogs then report
      "JR12", // a link between two issues reads the right way round from each
      "JR13", // a Doc exported as a PDF is attached to an issue, and the issue lists it
      "FD7", // a file sent as a content reference is attached to an issue as the bytes that were sent
      "FD13", // a file sent through an upload link is attached to an issue as the bytes that were sent
    ],
  },
  {
    key: "tasks",
    title: "see the lists, then make a task, rename it, finish it, remove it",
    steps: [
      "C10", // the first page of tasklists answers with a list shape
      "NF7", // a task list id tasks cannot find is refused naming the id and the account
      "TK1", // a task is created, renamed, completed and deleted
    ],
  },
  {
    key: "contacts",
    title: "add somebody, correct the entry, look them up, remove them",
    steps: [
      "C9",  // the first page of contacts answers with a list shape
      "CO1", // a contact is created, renamed, deleted, and a later get refused
      "CO2", // a contact search answers addressably
      "CO3", // the org directory read answers addressably
      "NF6", // a contact contacts cannot find is refused naming it and the account
    ],
  },
  {
    key: "slides",
    title: "make a deck, put something on it, read it back, throw it away",
    steps: [
      /* THIN AND ALREADY WHOLE. Both cases predate the regroup and between
       * them they cover all four slides tools, so this scenario adds no
       * step: it gives the two a home and an order. D6 owns its whole arc
       * on a deck it creates, so it runs first; C6 reads the standing
       * fixture deck, declares no `needs` and shares nothing, so it could
       * run anywhere. */
      "D6", // a deck is created, its title placeholder filled, read back, deleted
      "C6", // the fixture deck has exactly one slide with its control title
      "NF4", // a presentation id slides cannot find is refused naming the id and the account
      /* What a read returns, each on a deck it makes and deletes. */
      "S1", // a slide's table rows, the text inside a group, and its notes come back, and it says complete
      "S2", // start_slide and end_slide return that slide alone, with its number
    ],
  },
  {
    key: "confluence",
    title: "find a page, write one, comment on it, take it down",
    steps: [
      /* The two reads come first: a failure in them is the connector or the
       * space rather than anything this scenario wrote. */
      "C8",  // a bounded CQL search returns content from our own space
      "CF3", // a page listing of the fixture space answers addressably
      "CF1", // a page is created, edited, and deleted, and a later read refused
      "CF2", // a comment added to a page is visible to a later read
      "CF5", // footer and inline comments and their replies, listed in their threads
      "CF4", // an attachment named by CQL is found by the attachment endpoint
    ],
  },
  {
    key: "skills",
    title: "find a skill, load it, write one of your own, fork one, clean up",
    steps: [
      /* C13 reads the catalogue and needs nothing written, so it runs
       * first. SK2 goes last because it is the only step in the suite that
       * temporarily changes what a PUBLISHED skill means for this user. */
      "C13", // search returns a skill and get loads it
      "SK1", // a skill of your own is created, revised and deleted
      "SK2", // forking a published skill shadows it; deleting restores it
    ],
  },
  {
    key: "notion",
    title: "find a page, read it, read a database and its rows, keep two workspaces apart, then write and take back",
    steps: [
      /* THE READS FIRST, then the writes (SCRUM-366, stage 2). NT1 needs no
       * fixture, so it runs first and a red there is the token or the
       * workspace rather than a fixture. The reads see the fixtures before
       * any write has touched them.
       *
       * Every write is a restoring pair on something this run created and
       * labelled with the smoke prefix and the run stamp, under the fixture
       * page: created then trashed (read back in_trash), changed then
       * restored (read back). The send guard holds a test run's Notion
       * writes to the fixtures and what the run created; see send-guard.ts.
       * NT8 copies the fixture page, so it runs before any write has given
       * the fixture page a child. */
      "NT1", // list_users with me answers the connection's own bot
      "NT2", // the fixture page reads back with markdown and plain properties
      "NT3", // a search by that page's title finds it
      "NT4", // the fixture database lists the fixture data source, with a schema
      "NT5", // rows come back plain, and the cursor returns a different row
      "NT6", // the fixture page's comments answer the list shape
      "NT7", // each workspace sees only its own page; a workspace name routes to it
      "NT8", // the fixture page duplicated under its own label, the copy trashed
      "NT9", // a page created, its content edited and restored, its title changed and restored, trashed
      "NT10", // a created page moved under another and back, both trashed
      "NT11", // a comment on the fixture page created, edited, deleted
      "NT12", // a database created, a property added and removed, its data source and page trashed
      "NT13", // a row's properties set as plain values and restored
      "NT14", // a view created, queried through, renamed
      "NT15", // meeting notes come back with their summary and action items, the transcript only when asked
      "NT16", // a file sent as a content reference put on a created page as an image, the page trashed
    ],
  },
  {
    key: "brevo",
    title: "Brevo: the account, contacts and lists, a draft campaign, and the reports",
    steps: [
      /* SCRUM-468. On a test Brevo account, far under Brevo's hourly limits.
       * BR1 needs no fixture, so a red BR1 says the token is the problem.
       * Every write is a restoring pair on a fixture: the connector cannot
       * delete a contact or a campaign, so no case creates one, and no case
       * sends anything but a test to the reader (send-guard.ts). */
      "BR1", // the account and its campaigns answer
      "BR2", // a list, its members and a contact read back
      "BR3", // a contact's attribute changed and restored
      "BR4", // a contact added to a list and taken off it
      "BR5", // a draft campaign renamed and restored, and sent as a test to the reader
      "BR6", // templates, statistics, the event log and a recipients export
    ],
  },
  {
    key: "slack",
    title: "find the person and the channel, read it, post, reply, edit and restore, react, search, message yourself",
    steps: [
      /* SCRUM-454. Admin-only: the run's admin is the one Slack user, and the
       * public status page never shows this scenario. The reads come first
       * and touch nothing. Every write lands in the fixture channel or the
       * test user's own DM and carries the run stamp; the send guard refuses
       * anything else, and lets an edit, a reaction or a reply reach only a
       * message this run posted. The connector has no delete, so SL4's post,
       * SL5's reply, SL7's reaction and SL10's DM stay as labelled residue;
       * SL6 restores what it edits. */
      "SL1", // the test user's address resolves to a Slack user
      "SL2", // the fixture channel is listed, and its name read
      "SL3", // the fixture channel's history answers in the message shape
      "SL4", // a wrong expected name sends nothing; the labelled post lands
      "SL5", // a reply in the run's own thread reads back with the thread
      "SL6", // an edit to the run's message reads back, and so does restoring it
      "SL7", // a reaction lands on the run's message; a repeat says already there
      "SL8", // a search by the run's stamp finds the post
      "SL9", // the fixture channel's files are metadata, with no download links
      "SL10", // a DM to the test user's own address lands in their own DM
    ],
  },
  {
    key: "posthog",
    title: "PostHog, read-only, through PostHog's own server: a tool described, the project, a query",
    steps: [
      /* SCRUM-511. Admin-only, on HQ's own project. PostHog's own server is
       * passed through, so every step is one tool, `posthog__exec`, and what
       * differs is the command. That tool can change data in PostHog, so the
       * send guard reads each command: the describing verbs, and a call of
       * project-get or execute-sql, and nothing else. Nothing is written, so
       * nothing is restored. PH1 reads nothing of the project, so a red PH1
       * says the token or the pass-through is the problem. */
      "PH1", // info answers with the description of the tool it was asked about
      "PH2", // the project answers as the connection's project
      "PH3", // a query that reads no table answers with its one row
    ],
  },
];

/**
 * Tools NOBODY WILL COVER, and why.
 *
 * An uncovered tool is normally a gap: a step the lifecycle forgot. A few
 * are decisions instead, and the two look identical in a run's output
 * unless the decision is written down. Without this, the reason lives in a
 * commit message nobody reads while looking at a red dashboard, and the
 * next person to notice the gap closes it by writing the case the reason
 * says not to write.
 *
 * An entry is a claim that covering the tool would be WORSE than not, and
 * it has to say why in terms a reader can check.
 */
export const UNCOVERED_ON_PURPOSE: Record<string, string> = {
  "brevo-mcp__contact_create":
    "creates what the connector cannot delete: no Brevo tool removes a contact, so a case covering this would leave one behind on every run",
  "brevo-mcp__campaign_create":
    "creates what the connector cannot delete: no Brevo tool removes a campaign, so a case covering this would leave one behind on every run",
  "brevo-mcp__campaign_send":
    "sends a real campaign to every recipient on its lists, which cannot be recalled; a test run never sends one, and the send guard refuses it",
  "brevo-mcp__email_send":
    "sends a real email, which cannot be recalled; a test run sends only campaign tests to the reader, and the send guard refuses this",
  "gws-mcp__tasks_create_tasklist":
    "creates what the connector cannot delete: no tasks tool removes a tasklist, and gws_run is read-only for every service, so a case covering this would leave one list behind on every run",
};

/**
 * Cases regrouped into a scenario, one scenario per commit, in map order.
 *
 * Everything not yet placed is listed here rather than left to be noticed.
 * `scenarios.test.ts` asserts that placed and pending together are exactly
 * the registered cases, with no id in both and none in neither, so this
 * list cannot quietly go stale and a case cannot fall out of the suite
 * during the regroup. It shrinks to empty and then this constant goes.
 *
 * A pending case still RUNS: `CASES` is what "run everything" means. What
 * it cannot yet do is be selected by scenario, because it is not in one.
 */
export const REGROUP_PENDING: string[] = [
];

const BY_KEY = new Map(SCENARIOS.map((s) => [s.key, s]));

export function scenario(key: string): Scenario | undefined {
  return BY_KEY.get(key as ScenarioKey);
}

/** The scenario a case belongs to, or undefined while it is not yet placed. */
export function scenarioOf(caseId: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.steps.includes(caseId));
}

/** A case's 1-based position in its scenario, for the report. */
export function stepNumber(caseId: string): number | undefined {
  const s = scenarioOf(caseId);
  if (!s) return undefined;
  return s.steps.indexOf(caseId) + 1;
}
