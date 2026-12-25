/**
 * The table of which tool calls reach someone other than the user.
 *
 * Three things are held here: the table names every write tool in the
 * registry classification and nothing else, every argument an `own-address`
 * entry reads is an argument the plugin really serves in the shape the entry
 * expects, and each shape is read strictly. Whether a call then needs a
 * person is `skill-run-gate.test.ts`. The addresses are invented.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { NAMESPACE_SEPARATOR } from "./plugin-manager";
import { GWS_RUN_READ_METHODS } from "./gws-run-read-methods";
import { REGISTRY_CLASSIFICATION } from "./playground/registry-snapshot";
import { classifyWrite } from "./playground/tools";
import {
  DELETE_FOLDER_NOTE,
  OUTWARD_RULES,
  addressesNamed,
  outwardRuleFor,
  type OutwardRule,
  type OwnAddressRule,
  type TargetShape,
} from "./outward-targets";

const ME = "ada@example.com";
const ALSO_ME = "ada.work@example.test";
const OTHER = "grace@example.com";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
// Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
const plugin = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins", file)).href);

const namesOf = (kind: OutwardRule["kind"]) =>
  Object.entries(OUTWARD_RULES)
    .filter(([, rule]) => rule.kind === kind)
    .map(([name]) => name)
    .sort();

const ownAddressRule = (name: string): OwnAddressRule => {
  const rule = outwardRuleFor(name);
  if (rule?.kind !== "own-address") throw new Error(`${name} is not an own-address entry`);
  return rule;
};

describe("the table and the registry's write tools are the same set", () => {
  const registryWrites = REGISTRY_CLASSIFICATION.filter(([, kind]) => kind === "write").map(([name]) => name);
  const registryNames = new Set(REGISTRY_CLASSIFICATION.map(([name]) => name));

  it("every write tool in the registry has an entry, so a new one is classed before it ships", () => {
    expect(registryWrites.filter((name) => outwardRuleFor(name) === undefined)).toEqual([]);
  });

  it("every entry names a tool the registry has", () => {
    expect(Object.keys(OUTWARD_RULES).filter((name) => !registryNames.has(name))).toEqual([]);
  });

  it("no entry names a read: a read is never asked about", () => {
    expect(Object.keys(OUTWARD_RULES).filter((name) => !classifyWrite(name))).toEqual([]);
  });

  it("every entry is keyed by plugin and tool, so two plugins never share one", () => {
    for (const name of Object.keys(OUTWARD_RULES)) {
      const [slug, tool, ...rest] = name.split(NAMESPACE_SEPARATOR);
      expect(slug, name).toMatch(/^[a-z]+-mcp$/);
      expect(tool, name).toMatch(/^[a-z_]+$/);
      expect(rest, name).toEqual([]);
    }
  });

  it("a tool of the same name under another plugin has no entry", () => {
    expect(outwardRuleFor("gws-mcp__gmail_send")?.kind).toBe("own-address");
    expect(outwardRuleFor("other-mcp__gmail_send")).toBeUndefined();
    expect(outwardRuleFor("gmail_send")).toBeUndefined();
    expect(outwardRuleFor("slack-mcp__gmail_send")).toBeUndefined();
  });

  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])("%s is not an entry", (name) => {
    expect(outwardRuleFor(name)).toBeUndefined();
  });
});

describe("the classes, tool by tool", () => {
  it("these always need a person: who they reach is not in their arguments, or is never only the user", () => {
    expect(namesOf("always")).toEqual([
      "atlassian-mcp__confluence_add_comment",
      "atlassian-mcp__jira_add_comment",
      "atlassian-mcp__jira_delete_issue",
      "atlassian-mcp__jira_edit_comment",
      "brevo-mcp__campaign_send",
      "brevo-mcp__campaign_update",
      "brevo-mcp__list_members_update",
      "gws-mcp__calendar_delete_event",
      "gws-mcp__calendar_respond_to_event",
      "gws-mcp__calendar_update_event",
      "gws-mcp__gmail_send_draft",
      "notion-mcp__notion_create_comment",
      "notion-mcp__notion_update_comment",
      "slack-mcp__slack_message_post",
      "slack-mcp__slack_message_update",
      "slack-mcp__slack_reactions_add",
    ]);
  });

  it("these are automatic only when their arguments name nobody but the user", () => {
    expect(namesOf("own-address")).toEqual([
      "atlassian-mcp__jira_add_worklog",
      "atlassian-mcp__jira_link_issues",
      "brevo-mcp__campaign_send_test",
      "brevo-mcp__contact_create",
      "brevo-mcp__contact_update",
      "brevo-mcp__email_send",
      "gws-mcp__calendar_create_event",
      "gws-mcp__drive_share_file",
      "gws-mcp__gmail_forward",
      "gws-mcp__gmail_reply",
      "gws-mcp__gmail_send",
      "gws-mcp__gws_run",
      "slack-mcp__slack_dm_send",
    ]);
  });

  it("a draft is not a send", () => {
    expect(outwardRuleFor("gws-mcp__gmail_create_draft")).toEqual({ kind: "own-work" });
    expect(outwardRuleFor("gws-mcp__gmail_update_draft")).toEqual({ kind: "own-work" });
  });

  it("a change to a campaign or to a list's members always needs a person: either may already be set to send", () => {
    expect(outwardRuleFor("brevo-mcp__campaign_update")).toEqual({ kind: "always" });
    expect(outwardRuleFor("brevo-mcp__list_members_update")).toEqual({ kind: "always" });
    // A campaign not yet sent to anyone, and its status, stay the user's own work.
    expect(outwardRuleFor("brevo-mcp__campaign_create")).toEqual({ kind: "own-work" });
  });

  it("deleting an issue always needs a person: it is gone for everyone who could see it", () => {
    expect(outwardRuleFor("atlassian-mcp__jira_delete_issue")).toEqual({ kind: "always" });
  });

  it("one tool is never run by a skill run: the delete for good, which cannot be undone", () => {
    expect(namesOf("never")).toEqual(["gws-mcp__drive_delete_trashed_file"]);
  });

  it("every entry is one of the four kinds", () => {
    const kinds = new Set(Object.values(OUTWARD_RULES).map((rule) => rule.kind));
    expect([...kinds].sort()).toEqual(["always", "never", "own-address", "own-work"]);
  });

  it("deleting a trashed item for good is never a skill run's to do, and keeps its lines for an ordinary conversation's card", () => {
    expect(outwardRuleFor("gws-mcp__drive_delete_trashed_file")).toEqual({
      kind: "never",
      shows: ["file_id", "expected_name"],
      note: DELETE_FOLDER_NOTE,
    });
    // The card's fixed line names no argument: the arguments do not say whether the id is a folder's.
    expect(DELETE_FOLDER_NOTE).toMatch(/^If this is a folder, /);
    // Moving a file to the Trash can be taken back, and stays the user's own work.
    expect(outwardRuleFor("gws-mcp__drive_trash_file")).toEqual({ kind: "own-work" });
  });

  it("a new contact is the user's own work unless it is put on a list", () => {
    const rule = ownAddressRule("brevo-mcp__contact_create");
    const contact = { email: OTHER, attributes: { FIRSTNAME: "Grace" }, update_enabled: true };
    // On no list: nobody is reached. The contact's own address is not a recipient.
    expect(addressesNamed(rule, contact)).toEqual([]);
    expect(addressesNamed(rule, { ...contact, list_ids: [] })).toEqual([]);
    expect(addressesNamed(rule, { ...contact, list_ids: null })).toEqual([]);
    // On a list, or with lists it cannot read: it cannot be read as reaching nobody.
    for (const list_ids of [[3], [3, 4], 3, "3", {}, [null]]) {
      expect(addressesNamed(rule, { ...contact, list_ids }), JSON.stringify(list_ids)).toBeNull();
    }
  });

  it("an own-address entry can always fail: it has a target it requires or a condition", () => {
    for (const name of namesOf("own-address")) {
      const rule = ownAddressRule(name);
      const canFail = rule.targets.some((t) => t.required) || (rule.when ?? []).length > 0;
      expect(canFail, name).toBe(true);
    }
  });
});

type ServedTool = {
  name: string;
  inputSchema: {
    properties: Record<string, { type?: string; items?: { type?: string; properties?: Record<string, { type?: string }> } }>;
  };
};

describe("every argument an own-address entry reads is one the plugin serves, in the shape the entry expects", () => {
  const served = new Map<string, ServedTool>();
  beforeAll(async () => {
    for (const slug of ["gws-mcp", "atlassian-mcp", "brevo-mcp", "slack-mcp"]) {
      const mod = await plugin(`${slug}/src/tools/index.ts`);
      for (const tool of mod.allTools as ServedTool[]) served.set(`${slug}${NAMESPACE_SEPARATOR}${tool.name}`, tool);
    }
  });

  it.each(namesOf("own-address"))("%s accounts for every argument the tool takes, and for no other", (name) => {
    const rule = ownAddressRule(name);
    const accounted = [...rule.targets.map((t) => t.field), ...(rule.when ?? []).flatMap((c) => c.reads), ...rule.inert];
    expect(new Set(accounted).size, "an argument is listed twice").toBe(accounted.length);
    expect(accounted.sort()).toEqual(Object.keys(served.get(name)!.inputSchema.properties).sort());
  });

  const jsonShape: Record<TargetShape, (p: ServedTool["inputSchema"]["properties"][string]) => boolean> = {
    "address-header": (p) => p.type === "string",
    "plain-list": (p) => p.type === "string",
    address: (p) => p.type === "string",
    "address-or-id": (p) => p.type === "string",
    "address-array": (p) => p.type === "array" && p.items?.type === "string",
    "email-objects": (p) => p.type === "array" && p.items?.type === "object" && p.items.properties?.email?.type === "string",
  };

  /* An `always` or a `never` entry may name arguments for the approval card
   * to show whole. Each is one the plugin serves, or the card would show
   * nothing. */
  it("every argument an always or a never entry shows is one the plugin serves, each once", () => {
    const showing = Object.entries(OUTWARD_RULES).flatMap(([name, rule]) =>
      (rule.kind === "always" || rule.kind === "never") && rule.shows !== undefined ? [[name, rule.shows] as const] : []
    );
    expect(showing.map(([name]) => name)).toEqual(["gws-mcp__drive_delete_trashed_file"]);
    for (const [name, shows] of showing) {
      const properties = Object.keys(served.get(name)!.inputSchema.properties);
      expect(shows.length, name).toBeGreaterThan(0);
      expect(new Set(shows).size, `${name} lists an argument twice`).toBe(shows.length);
      expect(shows.filter((field) => !properties.includes(field)), name).toEqual([]);
    }
    // The delete for good shows everything it takes: both arguments say which file.
    expect([...showing[0]![1]].sort()).toEqual(Object.keys(served.get("gws-mcp__drive_delete_trashed_file")!.inputSchema.properties).sort());
  });

  it.each(namesOf("own-address"))("%s reads each target in the shape the schema declares", (name) => {
    const properties = served.get(name)!.inputSchema.properties;
    for (const target of ownAddressRule(name).targets) {
      expect(jsonShape[target.shape](properties[target.field]), `${target.field} as ${target.shape}`).toBe(true);
    }
  });
});

describe("the gws_run methods that read are reads in the plugin's own method table", () => {
  /* A POST that changes nothing: Calendar's free/busy lookup and Sheets'
   * developer metadata search both send their question in a body. */
  const POST_READS = new Set(["calendar freebusy.query", "sheets spreadsheets.developerMetadata.search"]);

  it("every method the list names is a GET, or one of the two reads sent as a POST", async () => {
    const { METHOD_TABLE } = (await plugin("gws-mcp/src/google-api/method-table.ts")) as {
      METHOD_TABLE: Record<string, { methods: Record<string, { httpMethod: string }> }>;
    };
    const notReads: string[] = [];
    let seen = 0;
    for (const [service, entry] of Object.entries(METHOD_TABLE)) {
      for (const [key, method] of Object.entries(entry.methods)) {
        const name = key.slice(key.lastIndexOf(".") + 1).toLowerCase();
        if (!GWS_RUN_READ_METHODS.has(name)) continue;
        seen += 1;
        if (method.httpMethod !== "GET" && !POST_READS.has(`${service} ${key}`)) notReads.push(`${service} ${key}`);
      }
    }
    expect(notReads).toEqual([]);
    expect(seen).toBeGreaterThan(50);
  });
});

describe("how each shape of target is read", () => {
  const send = ownAddressRule("gws-mcp__gmail_send");
  const named = (to: unknown, more: Record<string, unknown> = {}) => addressesNamed(send, { to, subject: "Weekly digest", ...more });

  it("a recipient header gives every address in it, lowercased", () => {
    expect(named(`${ME}, ${OTHER}`)).toEqual([ME, OTHER]);
    expect(named(`"Ada L." <Ada@Example.COM>`)).toEqual([ME]);
    expect(named(`Ada Lovelace <${ME}>`, { cc: `<${ALSO_ME}>`, bcc: OTHER })).toEqual([ME, ALSO_ME, OTHER]);
    expect(named(`  ${ME} ,${ALSO_ME}  `)).toEqual([ME, ALSO_ME]);
  });

  it("an ordinary quoted name is read, beside others and with spaces in it", () => {
    expect(named(`"Ada" <${ME}>`)).toEqual([ME]);
    expect(named(`"Ada Lovelace" <${ME}>`)).toEqual([ME]);
    expect(named(`"Ada L." <${ME}>, "A. Lovelace" <${ALSO_ME}>`)).toEqual([ME, ALSO_ME]);
  });

  /* The name is the one part of a recipient no reader has to agree on. A
   * quoted name that holds an address, or a comma, is where one reader sees
   * a name and another may see a recipient, so it is never read as a name. */
  it.each([
    ["an address", `"${OTHER}" <${ME}>`],
    ["an address beside a name", `"Ada ${OTHER}" <${ME}>`],
    ["the user's own address", `"${ME}" <${ME}>`],
    ["a lone at sign", `"Ada @ work" <${ME}>`],
    ["a comma", `"Lovelace, Ada" <${ME}>`],
    ["a comma and an address", `"Ada, ${OTHER}" <${ME}>`],
    ["only a comma", `"," <${ME}>`],
  ])("a quoted name holding %s cannot be read", (_label, to) => {
    expect(named(to)).toBeNull();
    // Nor as one recipient among readable ones, nor in an optional field.
    expect(named(`${ME}, ${to}`)).toBeNull();
    expect(named(ME, { cc: to })).toBeNull();
  });

  it("an optional field left out, null, or empty names nobody", () => {
    expect(named(ME, { cc: "", bcc: null })).toEqual([ME]);
  });

  it.each([
    ["no recipient at all", undefined],
    ["an empty recipient", ""],
    ["a recipient of spaces", "   "],
    ["a list where the schema says a string", [ME]],
    ["an object", { email: ME }],
    ["a number", 7],
    ["a group", `Team: ${ME};`],
    ["a group that names nobody", "undisclosed-recipients:;"],
    ["a comment, which the parser reads past", `${ME} (${OTHER})`],
    ["a comment holding a comma and an address", `${ME} (, ${OTHER})`],
    ["an escape", `${ME}\\, ${OTHER}`],
    ["a second line", `${ME}\r\nBcc: ${OTHER}`],
    ["a tab", `${ME}\t${OTHER}`],
    ["an address standing where a display name goes", `${OTHER} <${ME}>`],
    ["two quoted strings before the address", `"Ada" "L" <${ME}>`],
    ["a quoted local part", `"ada"@example.com`],
    ["a trailing comma", `${ME},`],
    ["an empty entry between commas", `${ME}, , ${ME}`],
    ["text after the address", `<${ME}> and friends`],
    ["a bare word", "ada"],
    // U+212A, the Kelvin sign, lowercases to an ASCII k: a different mailbox that would compare equal.
    ["an address with a letter from outside ASCII", "mi\u212Ae@example.com"],
    ["a space inside the angle brackets", `Ada < ${ME} >`],
  ])("a required recipient that is %s cannot be read", (_label, to) => {
    expect(named(to)).toBeNull();
  });

  it("one unreadable optional field makes the whole call unreadable", () => {
    expect(named(ME, { cc: [OTHER] })).toBeNull();
    expect(named(ME, { bcc: `${ME} (${OTHER})` })).toBeNull();
  });

  it("an argument the entry does not know makes the call unreadable, and account does not", () => {
    expect(named(ME, { reply_to: OTHER })).toBeNull();
    expect(named(ME, { account: ALSO_ME })).toEqual([ME]);
    expect(named(ME, { thread_id: "18c2f0a1b2c3d4e5", signature: false })).toEqual([ME]);
  });

  it("a plain list takes bare addresses only", () => {
    const create = ownAddressRule("gws-mcp__calendar_create_event");
    const event = { summary: "Focus time", start: "2027-03-01T09:00:00", end: "2027-03-01T10:00:00" };
    expect(addressesNamed(create, event)).toEqual([]);
    expect(addressesNamed(create, { ...event, attendees: `${ME}, ${OTHER}`, optional_attendees: ALSO_ME })).toEqual([ME, OTHER, ALSO_ME]);
    expect(addressesNamed(create, { ...event, attendees: `Ada <${ME}>` })).toBeNull();
    expect(addressesNamed(create, { ...event, attendees: `"Ada" <${ME}>` })).toBeNull();
    expect(addressesNamed(create, { ...event, attendees: [ME] })).toBeNull();
    expect(addressesNamed(create, { ...event, attendees: `${ME},` })).toBeNull();
  });

  it("a single address is exactly one bare address", () => {
    const share = ownAddressRule("gws-mcp__drive_share_file");
    const file = { file_id: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345", role: "reader" };
    expect(addressesNamed(share, { ...file, email: ` ${ME.toUpperCase()} ` })).toEqual([ME]);
    for (const email of [undefined, "", `${ME}, ${OTHER}`, `Ada <${ME}>`, [ME], { email: ME }, 5]) {
      expect(addressesNamed(share, { ...file, email }), JSON.stringify(email)).toBeNull();
    }
  });

  it("a field that takes an address or an id names nobody when it holds an id", () => {
    const dm = ownAddressRule("slack-mcp__slack_dm_send");
    expect(addressesNamed(dm, { user: "U0123ABCD", text: "Standup notes", expected_user_email: ME })).toEqual([ME]);
    expect(addressesNamed(dm, { user: OTHER, text: "Standup notes", expected_user_email: ME })).toEqual([OTHER, ME]);
    expect(addressesNamed(dm, { user: ["U0123ABCD"], text: "Standup notes", expected_user_email: ME })).toBeNull();
    expect(addressesNamed(dm, { user: "U0123ABCD", text: "Standup notes" })).toBeNull();
  });

  it("a list of addresses must be a list, of strings, each one address", () => {
    const test = ownAddressRule("brevo-mcp__campaign_send_test");
    expect(addressesNamed(test, { campaign_id: 12, emails: [ME, ALSO_ME] })).toEqual([ME, ALSO_ME]);
    for (const emails of [undefined, [], ME, [ME, 5], [ME, ""], [`${ME}, ${OTHER}`], [`Ada <${ME}>`], [[ME]], { 0: ME }]) {
      expect(addressesNamed(test, { campaign_id: 12, emails }), JSON.stringify(emails)).toBeNull();
    }
  });

  it("a list of recipients must be a list of objects, each with one address under email", () => {
    const send = ownAddressRule("brevo-mcp__email_send");
    expect(addressesNamed(send, { template_id: 3, to: [{ email: ME, name: "Ada" }, { email: ALSO_ME }] })).toEqual([ME, ALSO_ME]);
    for (const to of [undefined, [], [ME], [{ name: "Ada" }], [{ email: [ME] }], [{ email: ME }, null], { email: ME }, ME]) {
      expect(addressesNamed(send, { template_id: 3, to }), JSON.stringify(to)).toBeNull();
    }
  });
});
