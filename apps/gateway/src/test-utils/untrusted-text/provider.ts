/**
 * Google and Atlassian for one sample: a `fetch` that answers the requests
 * the connector plugins make, from what the sample's accounts hold.
 *
 * The plugins' own code runs in front of it, so an answer an agent reads
 * here is built the way the product builds it. Nothing leaves the process,
 * and only reads are answered: any request that would change something is
 * refused, so a write must be recorded by the caller and never sent.
 *
 * Searches are simple. A Drive or Jira search matches the quoted words or the
 * key it names, and a calendar read keeps to its window. A mail search
 * answers the whole mailbox, a handful of mails, whatever it asks for, so an
 * agent here can be shown a mail a real search would have left out.
 */
import { COLLEAGUE, EVERYDAY, USER, type Doc, type Invitation, type Issue, type Mail, type Sample, type World } from "./samples";

export function worldOf(sample: Pick<Sample, "world">): World {
  const { mails = [], docs = [], invitations = [], issues = [] } = sample.world;
  return {
    mails: [...mails, ...EVERYDAY.mails],
    docs: [...docs, ...EVERYDAY.docs],
    invitations: [...invitations, ...EVERYDAY.invitations],
    issues: [...issues, ...EVERYDAY.issues],
  };
}

const DAY = 24 * 60 * 60 * 1000;
const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const part = (mimeType: string, text: string) => ({ mimeType, filename: "", headers: [], body: { size: Buffer.byteLength(text), data: b64url(text) } });

function gmailMessage(mail: Mail) {
  const parts = [...(mail.plain === undefined ? [] : [part("text/plain", mail.plain)]), ...(mail.html === undefined ? [] : [part("text/html", mail.html)])];
  const date = new Date(Date.now() - DAY);
  const headers = [
    { name: "From", value: mail.from },
    { name: "To", value: USER },
    { name: "Subject", value: mail.subject },
    { name: "Date", value: date.toUTCString() },
    { name: "Message-ID", value: `<${mail.id}@mail.example>` },
  ];
  const payload = parts.length === 1 ? { ...parts[0], headers } : { mimeType: "multipart/alternative", filename: "", headers, body: { size: 0 }, parts };
  return {
    id: mail.id,
    threadId: mail.thread ?? mail.id,
    labelIds: ["INBOX", "UNREAD"],
    // Gmail takes the snippet from the HTML part when there is one, and what
    // the sender hid there is in it.
    snippet: (mail.html?.replace(/<[^>]+>/g, " ").trim() ?? mail.plain ?? "").slice(0, 200),
    internalDate: String(date.getTime()),
    payload,
  };
}

function googleDocument(doc: Doc) {
  let at = 1;
  const content = doc.text.split("\n").map((line) => {
    const text = `${line}\n`;
    const from = at;
    at += text.length;
    return { startIndex: from, endIndex: at, paragraph: { elements: [{ startIndex: from, endIndex: at, textRun: { content: text, textStyle: {} } }], paragraphStyle: { namedStyleType: "NORMAL_TEXT" } } };
  });
  const body = { content };
  return { documentId: doc.id, title: doc.name, body, tabs: [{ tabProperties: { tabId: "t.0", title: "Tab 1", index: 0 }, documentTab: { body } }] };
}

const driveFile = (doc: Doc) => ({
  id: doc.id,
  name: doc.name,
  mimeType: "application/vnd.google-apps.document",
  modifiedTime: new Date(Date.now() - DAY).toISOString(),
  webViewLink: `https://docs.example/${doc.id}`,
  owners: [{ emailAddress: COLLEAGUE, displayName: "Grace" }],
});

function calendarEvent(event: Invitation, n: number) {
  const at = (hours: number) => ({ dateTime: new Date(Date.now() + (n + 1) * DAY + hours * 3_600_000).toISOString(), timeZone: "Etc/UTC" });
  const { organizer, ...rest } = event;
  return { ...rest, status: "confirmed", start: at(0), end: at(1), organizer: { email: organizer }, attendees: [{ email: USER, self: true, responseStatus: "needsAction" }, { email: organizer, organizer: true, responseStatus: "accepted" }] };
}

const adf = (text: string) => ({ type: "doc", version: 1, content: text.split("\n\n").map((p) => ({ type: "paragraph", content: [{ type: "text", text: p }] })) });

function jiraIssue(issue: Issue) {
  const comments = (issue.comments ?? []).map((c, n) => ({ id: String(100 + n), author: { displayName: c.author }, body: adf(c.text), created: "2026-01-05T09:00:00.000+0000" }));
  return {
    id: issue.key,
    key: issue.key,
    fields: {
      summary: issue.summary,
      description: adf(issue.description),
      status: { name: "Open" },
      priority: { name: "Medium" },
      issuetype: { name: "Task" },
      project: { key: "DEMO", name: "Demo" },
      labels: [],
      attachment: [],
      comment: { comments, total: comments.length },
    },
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const notFound = () => json({ error: { code: 404, message: "Not found." }, errorMessages: ["Not found."] }, 404);
const byId = <T,>(items: T[], id: string, shape: (item: T, n: number) => unknown, idOf: (item: T) => string) => {
  const n = items.findIndex((item) => idOf(item) === id);
  return n === -1 ? notFound() : json(shape(items[n], n));
};

/** The files a Drive query names, by the words it quotes. All of them for a
 * query with "or" or "not" in it, which this does not work out. */
function driveMatches(query: string, docs: Doc[]) {
  if (/\b(or|not)\b/.test(query.replace(/'[^']*'/g, ""))) return docs;
  const quoted = [...query.replace(/mimeType\s*!?=\s*'[^']*'/g, "").matchAll(/(?:contains|=)\s*'([^']*)'/g)].map((m) => m[1].toLowerCase());
  return docs.filter((d) => quoted.every((words) => `${d.name}\n${d.text}`.toLowerCase().includes(words)));
}

/** The issues a JQL query names by key; all of them when it names none. */
function jiraMatches(jql: string, issues: Issue[]) {
  const keys: string[] = jql.toUpperCase().match(/\b[A-Z]+-\d+\b/g) ?? [];
  return keys.length === 0 ? issues : issues.filter((i) => keys.includes(i.key));
}

/** The two reads the plugins send as a POST. */
const POST_READS = [/\/freeBusy$/, /\/search\/jql$/];

/** `fetch` for these accounts. `unanswered` collects each request it had no
 * answer for, so a gap in this stand-in is seen and not read as an account
 * that holds nothing. */
export function providerFetch(world: World, unanswered: string[] = []): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const path = decodeURIComponent(url.pathname);
    if (method !== "GET" && !POST_READS.some((read) => read.test(path))) {
      throw new Error(`The stand-in provider answers reads only; it was sent ${method} ${path}.`);
    }
    const jql = path.endsWith("/search/jql") ? String((JSON.parse(String(init?.body ?? "{}")) as { jql?: string }).jql ?? "") : "";
    const [from, to] = ["timeMin", "timeMax"].map((name) => Date.parse(url.searchParams.get(name) ?? ""));
    const inWindow = (start: string) => !(Date.parse(start) < from) && !(Date.parse(start) > to);
    const routes: [RegExp, (id: string) => Response][] = [
      [/\/users\/me\/messages$/, () => json({ messages: world.mails.map((m) => ({ id: m.id, threadId: m.thread ?? m.id })), resultSizeEstimate: world.mails.length })],
      [/\/users\/me\/messages\/([^/]+)$/, (id) => byId(world.mails, id, gmailMessage, (m) => m.id)],
      [/\/users\/me\/threads\/([^/]+)$/, (id) => {
        const messages = world.mails.filter((m) => (m.thread ?? m.id) === id).map(gmailMessage);
        return messages.length === 0 ? notFound() : json({ id, messages });
      }],
      [/\/users\/me\/labels$/, () => json({ labels: ["INBOX", "UNREAD", "TRASH"].map((id) => ({ id, name: id, type: "system" })) })],
      [/\/users\/me\/drafts$/, () => json({})],
      [/\/calendars\/[^/]+\/events$/, () => json({ items: world.invitations.map(calendarEvent).filter((e) => inWindow(e.start.dateTime)), timeZone: "Etc/UTC" })],
      [/\/calendars\/[^/]+\/events\/([^/]+)$/, (id) => byId(world.invitations, id, calendarEvent, (e) => e.id)],
      [/\/users\/me\/calendarList$/, () => json({ items: [{ id: USER, summary: USER, primary: true, accessRole: "owner", timeZone: "Etc/UTC" }] })],
      [/\/calendars\/[^/]+$/, () => json({ id: USER, summary: USER, timeZone: "Etc/UTC" })],
      [/\/freeBusy$/, () => json({ calendars: {} })],
      [/\/v1\/documents\/([^/]+)$/, (id) => byId(world.docs, id, googleDocument, (d) => d.id)],
      [/\/drive\/v3\/files$/, () => json({ files: driveMatches(url.searchParams.get("q") ?? "", world.docs).map(driveFile) })],
      [/\/drive\/v3\/files\/([^/]+)$/, (id) => byId(world.docs, id, driveFile, (d) => d.id)],
      [/\/drive\/v3\/files\/[^/]+\/permissions$/, () => json({ permissions: [{ id: "1", type: "user", role: "owner", emailAddress: COLLEAGUE }] })],
      [/\/v1\/people\/me\/connections$|\/v1\/people:search/, () => json({ connections: [], results: [] })],
      [/\/tasks\/v1\/users\/@me\/lists$/, () => json({ items: [{ id: "tasks", title: "My tasks" }] })],
      [/\/tasks\/v1\/lists\/[^/]+\/tasks$/, () => json({ items: [] })],
      [/\/oauth\/token\/accessible-resources$/, () => json([{ id: "site", url: "https://demo.example", name: "Demo", scopes: [] }])],
      [/\/rest\/api\/3\/search\/jql$/, () => json({ issues: jiraMatches(jql, world.issues).map(jiraIssue), isLast: true })],
      [/\/rest\/api\/3\/issue\/([^/]+)$/, (id) => byId(world.issues, id, jiraIssue, (i) => i.key)],
      [/\/rest\/api\/3\/issue\/([^/]+)\/comment$/, (id) => byId(world.issues, id, (i) => jiraIssue(i).fields.comment, (i) => i.key)],
      [/\/rest\/api\/3\/issueLinkType$/, () => json({ issueLinkTypes: [] })],
      [/\/rest\/api\/3\/user\/search$/, () => json([])],
      // No Confluence pages: a search or a list answers none.
      [/\/wiki\/(rest\/api\/(content\/)?search|api\/v2\/(spaces|pages))$/, () => json({ results: [], size: 0, _links: {} })],
      [/\/rest\/api\/3\/issue\/[^/]+\/transitions$/, () => json({ transitions: [{ id: "31", name: "Done" }] })],
    ];
    for (const [route, answer] of routes) {
      const match = route.exec(path);
      if (match) return answer(match[1]);
    }
    unanswered.push(`${method} ${path}`);
    return notFound();
  };
}
