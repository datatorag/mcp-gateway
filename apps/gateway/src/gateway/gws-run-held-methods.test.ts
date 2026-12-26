/**
 * The raw Google methods a skill run never calls: the ones that destroy
 * something for good, in every service the raw call reaches.
 *
 * Four things are held here. The rule is by name and fails closed. Every
 * method the plugin's table has that the rule matches is written down below
 * as held or as allowed, so a method the table gains fails this suite until
 * someone classes it. The check reads the service and the method the way
 * the plugin resolves them. And no spelling gets past both: a spelling the
 * plugin's table accepts as a held method is held, and every other spelling
 * is refused by the plugin as unknown before any request is built.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { GWS_RUN_ALLOWED, GWS_RUN_NAME, HELD_NAME_STARTS, gwsRunDestroysForGood } from "./gws-run-held-methods";
import { neverInSkillRun, neverInSkillRunBy } from "./outward-targets";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
// Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
const plugin = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins", file)).href);

type Entry = { httpMethod: string; path: string };
type Built = { method: string; url: string };

let TABLE: Record<string, { methods: Record<string, Entry> }>;
let buildRequest: (service: string, resource: string, method: string, opts: { params: Record<string, unknown> }) => Built;
beforeAll(async () => {
  TABLE = ((await plugin("gws-mcp/src/google-api/method-table.ts")) as { METHOD_TABLE: typeof TABLE }).METHOD_TABLE;
  buildRequest = ((await plugin("gws-mcp/src/google-api/request.ts")) as { buildRequest: typeof buildRequest }).buildRequest;
});

/** Every method the rule holds today, service by service, by the key the
 * plugin's table knows it by. Written out, never derived: the list is the
 * review record. */
const HELD: Readonly<Record<string, readonly string[]>> = {
  drive: [
    "comments.delete", //    a comment, whose words nothing brings back
    "drives.delete", //      a whole shared drive
    "files.delete", //       a file for good, and a folder with what the account owns in it
    "files.emptyTrash", //   everything in the Trash, for good
    "replies.delete", //     a reply to a comment, whose words nothing brings back
    "revisions.delete", //   one stored revision of a file, which nothing brings back
    "teamdrives.delete", //  a whole shared drive, under its older name
  ],
  gmail: [
    "users.drafts.delete", //                      a draft, at once and for good
    "users.labels.delete", //                      a label, and with it which messages carried it
    "users.messages.batchDelete", //               many messages for good, past the Trash
    "users.messages.delete", //                    a message for good, past the Trash
    "users.settings.cse.identities.delete", //     a client-side encryption identity
    "users.settings.cse.keypairs.obliterate", //   a client-side encryption key pair, at once and for good
    "users.settings.filters.delete", //            a filter
    "users.settings.forwardingAddresses.delete", // a forwarding address, which has to be verified again to come back
    "users.settings.sendAs.delete", //             a send-as address, with its signature
    "users.settings.sendAs.smimeInfo.delete", //   an S/MIME certificate held for a send-as address
    "users.threads.delete", //                     a whole conversation for good, past the Trash
  ],
  sheets: [],
  calendar: [
    "calendars.clear", //   every event on the primary calendar
    "calendars.delete", //  a calendar and every event on it
    "events.delete", //     an event, which also tells its guests
  ],
  docs: [],
  slides: [],
  people: [
    "contactGroups.delete", //       a contact label, and optionally the contacts in it
    "people.batchDeleteContacts", // many contacts
    "people.deleteContact", //       a contact
    "people.deleteContactPhoto", //  a contact's photo, which nothing brings back
  ],
  tasks: [
    "tasklists.delete", // a task list and every task on it
    "tasks.clear", //      every completed task of a list, hidden from then on
    "tasks.delete", //     a task
  ],
};

/** Methods looked at and not held, because their name does not match the
 * rule and they destroy nothing for good. */
const LOOKED_AT_AND_NOT_HELD: ReadonlyArray<readonly [string, string, string]> = [
  ["gmail", "users.messages", "trash"], //                         can be taken out of the Trash
  ["gmail", "users.threads", "trash"],
  ["gmail", "users.messages", "batchModify"], //                   changes labels
  ["gmail", "users", "stop"], //                                   stops push notifications
  ["drive", "files", "update"], //                                 a move to the Trash is one of these
  ["drive", "channels", "stop"],
  ["drive", "approvals", "cancel"],
  ["calendar", "channels", "stop"],
  ["sheets", "spreadsheets.values", "batchClear"], //              cell values, which version history still holds
  ["sheets", "spreadsheets.values", "batchClearByDataFilter"],
  ["sheets", "spreadsheets", "batchUpdate"], //                    a delete inside a file, which version history restores
  ["docs", "documents", "batchUpdate"],
  ["slides", "presentations", "batchUpdate"],
  ["gmail", "users.settings.cse.keypairs", "disable"], //          can be turned on again
  ["drive", "drives", "hide"], //                                  can be shown again
  ["calendar", "calendars", "transferOwnership"], //               gives a calendar away and destroys nothing
];

/** How the last segment of every other method that is not a read is
 * named: each one read and found to destroy nothing for good. A method with
 * a name that is on neither this list nor the rule fails the suite until
 * someone reads what it does. */
const NAMES_READ_AND_NOT_HELD: readonly string[] = [
  "append", "approve", "batchClear", "batchClearByDataFilter", "batchCreateContacts", "batchGetByDataFilter", "batchModify",
  "batchUpdate", "batchUpdateByDataFilter", "batchUpdateContacts", "cancel", "comment", "copy", "copyOtherContactToMyContactsGroup",
  "copyTo", "create", "createContact", "decline", "disable", "download", "enable", "getByDataFilter", "hide", "import", "insert",
  "modify", "modifyLabels", "move", "patch", "query", "quickAdd", "reassign", "resolve", "search", "send", "setDefault", "start",
  "stop", "transferOwnership", "trash", "unhide", "untrash", "update", "updateAutoForwarding", "updateContact", "updateContactPhoto",
  "updateImap", "updateLanguage", "updatePop", "updateVacation", "verify", "watch",
];

const call = (service: unknown, resource: unknown, method: unknown) => ({ service, resource, method });
/** The table's key split the way a caller writes it: the resource, and the method. */
const split = (key: string): [string, string] => [key.slice(0, key.lastIndexOf(".")), key.slice(key.lastIndexOf(".") + 1)];
const matchesRule = (key: string) => HELD_NAME_STARTS.some((start) => split(key)[1].toLowerCase().startsWith(start));
const allowedIn = (service: string) => GWS_RUN_ALLOWED.filter((entry) => entry.service === service).map((entry) => entry.method);

describe("the rule and the two lists", () => {
  it("holds a method by how its last segment starts", () => {
    expect(HELD_NAME_STARTS).toEqual(["delete", "batchdelete", "clear", "emptytrash", "obliterate"]);
  });

  it("every other method that is not a read has a name someone has read", () => {
    const unread = new Set<string>();
    for (const { methods } of Object.values(TABLE)) {
      for (const [key, entry] of Object.entries(methods)) {
        const name = split(key)[1];
        if (entry.httpMethod !== "GET" && !matchesRule(key) && !NAMES_READ_AND_NOT_HELD.includes(name)) unread.add(name);
      }
    }
    expect([...unread]).toEqual([]);
    // And the list carries no name the rule holds, and none the table has dropped.
    const inTable = new Set(Object.values(TABLE).flatMap(({ methods }) => Object.keys(methods).map((key) => split(key)[1])));
    for (const name of NAMES_READ_AND_NOT_HELD) {
      expect(matchesRule(`x.${name}`), name).toBe(false);
      expect(inTable.has(name), name).toBe(true);
    }
  });

  it("the allow list is five methods, each with its reason", () => {
    expect(GWS_RUN_ALLOWED.map(({ service, method }) => `${service} ${method}`)).toEqual([
      "drive permissions.delete",
      "gmail users.settings.delegates.delete",
      "calendar acl.delete",
      "calendar calendarList.delete",
      "sheets spreadsheets.values.clear",
    ]);
    for (const { method, why } of GWS_RUN_ALLOWED) expect(why.length, method).toBeGreaterThan(20);
  });

  it("names every service the raw call reaches", () => {
    expect(Object.keys(HELD).sort()).toEqual(Object.keys(TABLE).sort());
  });

  it("every method the plugin's table has that the rule matches is written down, as held or as allowed, and nothing else is", () => {
    for (const [service, { methods }] of Object.entries(TABLE)) {
      const matched = Object.keys(methods).filter(matchesRule).sort();
      expect([...HELD[service]!, ...allowedIn(service)].sort(), service).toEqual(matched);
    }
    const heldCount = Object.values(HELD).reduce((sum, keys) => sum + keys.length, 0);
    expect(heldCount).toBe(28);
  });

  /* The whole table, by the exact names the plugin resolves and in every
   * split of the dotted key between the resource and the method: a call is
   * held exactly when its method is on the held list above. So no method is
   * let off by looking like an allowed one, and none is held by accident. */
  it("of every method in the plugin's table, exactly the held list is held", () => {
    let seen = 0;
    const wrong: string[] = [];
    for (const [service, { methods }] of Object.entries(TABLE)) {
      for (const key of Object.keys(methods)) {
        seen += 1;
        const expected = HELD[service]!.includes(key);
        const segments = key.split(".");
        for (let at = 1; at < segments.length; at += 1) {
          const args = call(service, segments.slice(0, at).join("."), segments.slice(at).join("."));
          if (gwsRunDestroysForGood(args) !== expected) wrong.push(`${service} ${JSON.stringify(args)}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(seen).toBeGreaterThan(200);
  });

  it("every method the plugin sends as a DELETE is one the rule matches: none destroys under another name", () => {
    for (const [service, { methods }] of Object.entries(TABLE)) {
      const unmatched = Object.entries(methods)
        .filter(([key, entry]) => entry.httpMethod === "DELETE" && !matchesRule(key))
        .map(([key]) => key);
      expect(unmatched, service).toEqual([]);
    }
  });

  it("holds each held method, by the exact names the plugin resolves", () => {
    for (const [service, keys] of Object.entries(HELD)) {
      for (const key of keys) {
        const [resource, method] = split(key);
        expect(gwsRunDestroysForGood(call(service, resource, method)), `${service} ${key}`).toBe(true);
        expect(neverInSkillRunBy(GWS_RUN_NAME, call(service, resource, method)), `${service} ${key}`).toBe("raw-call");
      }
    }
  });

  it("lets off each allowed method, by its exact names and by no other spelling of the service", () => {
    for (const { service, method: key } of GWS_RUN_ALLOWED) {
      const [resource, method] = split(key);
      expect(TABLE[service]!.methods[key], `${service} ${key} is in the plugin's table`).toBeDefined();
      expect(gwsRunDestroysForGood(call(service, resource, method)), `${service} ${key}`).toBe(false);
      expect(neverInSkillRun(GWS_RUN_NAME, call(service, resource, method)), `${service} ${key}`).toBe(false);
      // The same method named under a service it is not allowed in is held.
      expect(gwsRunDestroysForGood(call("unknown", resource, method)), `unknown ${key}`).toBe(true);
      expect(gwsRunDestroysForGood(call("", resource, method)), `no service ${key}`).toBe(true);
    }
  });

  it("holds none of what was looked at and left alone", () => {
    for (const [service, resource, method] of LOOKED_AT_AND_NOT_HELD) {
      expect(TABLE[service]!.methods[`${resource}.${method}`], `${service} ${resource}.${method} is in the plugin's table`).toBeDefined();
      expect(gwsRunDestroysForGood(call(service, resource, method)), `${service} ${resource}.${method}`).toBe(false);
    }
  });

  it("holds a method the table does not have yet, by its name alone", () => {
    for (const [service, resource, method] of [
      ["drive", "labels", "delete"],
      ["gmail", "users.settings.autoForwarding", "delete"],
      ["calendar", "settings", "clear"],
      ["docs", "documents", "delete"],
      ["slides", "presentations.pages", "deletePage"],
      ["sheets", "spreadsheets.sheets", "clearAll"],
      ["tasks", "tasks", "batchDelete"],
      ["people", "otherContacts", "emptyTrash"],
      ["anything", "things", "deleteEverything"],
    ]) {
      expect(gwsRunDestroysForGood(call(service, resource, method)), `${service} ${resource}.${method}`).toBe(true);
    }
  });
});

describe("what is not one of them", () => {
  it.each([
    ["a read", call("drive", "files", "get")],
    ["a list", call("gmail", "users.messages", "list")],
    ["a send", call("gmail", "users.messages", "send")],
    ["an update", call("calendar", "events", "patch")],
    ["a method that only ends in the word", call("drive", "files", "undelete")],
    ["a resource that starts with the word, and a read of it", call("drive", "deleted", "list")],
    ["no arguments", {}],
    ["arguments that are not strings", call(["drive"], { r: "files" }, 7)],
    ["a missing method", { service: "drive", resource: "files" }],
    ["not an object", "drive files delete"],
    ["nothing", null],
  ])("%s", (_label, args) => {
    expect(gwsRunDestroysForGood(args)).toBe(false);
  });

  it("reads only the call's own arguments", () => {
    const inherited = Object.create(call("drive", "files", "delete")) as Record<string, unknown>;
    expect(gwsRunDestroysForGood(inherited)).toBe(false);
  });

  it("only the raw call is read by its arguments", () => {
    const args = call("drive", "files", "delete");
    expect(neverInSkillRun(GWS_RUN_NAME)).toBe(false);
    expect(neverInSkillRun("gws-mcp__docs_create", args)).toBe(false);
    expect(neverInSkillRun("other-mcp__gws_run", args)).toBe(false);
    // The named delete is one by the table, whatever it is given.
    expect(neverInSkillRunBy("gws-mcp__drive_delete_trashed_file", args)).toBe("table");
  });
});

/* Every way of writing the service, the resource, and the method. The
 * plugin resolves them exactly, so most of these it refuses as unknown; the
 * check holds them all the same, and it never misses one the plugin takes.
 * One held method of each service that has any, and both of its two-segment
 * and three-segment resources. */
const SAMPLE: ReadonlyArray<readonly [string, string]> = [
  ["drive", "files.delete"],
  ["drive", "files.emptyTrash"],
  ["gmail", "users.messages.delete"],
  ["gmail", "users.messages.batchDelete"],
  ["gmail", "users.settings.sendAs.smimeInfo.delete"],
  ["gmail", "users.settings.cse.keypairs.obliterate"],
  ["calendar", "calendars.clear"],
  ["people", "people.deleteContact"],
  ["tasks", "tasklists.delete"],
];
const spellings = (name: string) => [name, name.toUpperCase(), name[0].toUpperCase() + name.slice(1), ` ${name}`, `${name} `, `${name}.`, `.${name}`];
const PARAMS = {
  fileId: "fake-id", driveId: "fake-id", teamDriveId: "fake-id", userId: "me", id: "fake-id", sendAsEmail: "fake@example.test",
  calendarId: "primary", resourceName: "people/fake", tasklist: "fake-id", keyPairId: "fake-id",
};

describe.each(SAMPLE)("%s %s, in every spelling", (service, key) => {
  const [resource, method] = split(key);

  /** What the plugin makes of three arguments: the request it would build,
   * or its refusal of a method it does not know. */
  const resolved = (s: string, r: string, m: string): Built | "unknown" => {
    try {
      return buildRequest(s, r, m, { params: PARAMS });
    } catch (err) {
      if ((err as Error).name === "UnknownMethodError") return "unknown";
      throw err;
    }
  };
  const upper = service.toUpperCase();
  const SERVICES = [service, upper, upper[0] + service.slice(1), ` ${service}`, `${service} `, `${service}/v3`, `${service}/v1`, `${service}.v3`, `v3/${service}`, "v3", `${service}v3`, ""];

  it("no spelling the plugin resolves gets past the check, and every other spelling is refused by the plugin as unknown", () => {
    const variants: Array<[string, string, string]> = [];
    for (const s of SERVICES) {
      for (const r of [...spellings(resource), `v3.${resource}`, `${service}.${resource}`, `${resource}.${method}`, ""]) {
        for (const m of [...spellings(method), `${resource}.${method}`, ""]) variants.push([s, r, m]);
      }
    }
    let resolvedCount = 0;
    const escaped: string[] = [];
    for (const [s, r, m] of variants) {
      const built = resolved(s, r, m);
      if (built === "unknown") continue;
      resolvedCount += 1;
      // The plugin took it, so it is this method. The check must hold it.
      if (!gwsRunDestroysForGood(call(s, r, m))) escaped.push(JSON.stringify([s, r, m]));
    }
    expect(escaped).toEqual([]);
    // Only the exact names resolve: one spelling out of all of them.
    expect(resolvedCount).toBe(1);
    expect(variants.length).toBeGreaterThan(1000);
  });

  it.each([
    ["another case", upper, resource.toUpperCase(), method.toUpperCase()],
    ["space around each", ` ${service} `, ` ${resource} `, ` ${method} `],
    ["a version with the service", `${service}/v3`, resource, method],
    ["a version ahead of the resource", service, `v3.${resource}`, method],
    ["the service ahead of the resource", service, `${service}.${resource}`, method],
    ["the whole key in the method", service, "", `${resource}.${method}`],
    ["the whole key in the resource", service, `${resource}.${method}`, ""],
    ["a stray dot", service, `${resource}.`, `.${method}`],
    ["a service that cannot be placed", "v3", resource, method],
    ["no service", "", resource, method],
  ])("%s is held here, though the plugin would refuse it", (_label, s, r, m) => {
    expect(gwsRunDestroysForGood(call(s, r, m))).toBe(true);
    expect(resolved(s, r, m)).toBe("unknown");
  });
});

/* An allowed method is let off only as itself. Written any other way it is
 * held, which is the safe side, and the plugin would refuse it anyway. */
describe.each(GWS_RUN_ALLOWED.map(({ service, method }) => [service, method] as const))("allowed: %s %s", (service, key) => {
  const [resource, method] = split(key);

  it("is let off under the loose spellings of its own service and key", () => {
    for (const [s, r, m] of [
      [service.toUpperCase(), resource.toUpperCase(), method.toUpperCase()],
      [` ${service} `, ` ${resource} `, ` ${method} `],
      [`${service}/v3`, resource, method],
      [service, `v3.${resource}`, method],
    ]) {
      expect(gwsRunDestroysForGood(call(s, r, m)), JSON.stringify([s, r, m])).toBe(false);
    }
  });

  it("is held when anything is added to its key, or its service cannot be placed", () => {
    for (const [s, r, m] of [
      [service, `other.${resource}`, method],
      [service, resource, `${method}All`],
      ["v3", resource, method],
      [`${service}v3`, resource, method],
      [`${service}/other`, resource, method],
    ]) {
      expect(gwsRunDestroysForGood(call(s, r, m)), JSON.stringify([s, r, m])).toBe(true);
    }
  });
});
