/**
 * The raw Drive methods a skill run never calls: the ones that delete a
 * file, a folder, or a whole shared drive for good.
 *
 * Three things are held here. The list is a named list, equal with its
 * left-out twin to every Drive method the plugin's table sends as a DELETE.
 * The check reads the service and the method the way the plugin resolves
 * them. And no spelling gets past both: a spelling the plugin's table
 * accepts as one of these methods is held, and every other spelling is
 * refused by the plugin as unknown before any request is built.
 */

import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { GWS_RUN_DELETES_FOR_GOOD, GWS_RUN_NAME, gwsRunDeletesForGood } from "./gws-run-held-methods";
import { neverInSkillRun } from "./outward-targets";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
// Imported by a computed URL, so the gateway's typecheck does not follow into the plugin.
const plugin = (file: string) => import(/* @vite-ignore */ pathToFileURL(path.join(REPO_ROOT, "plugins", file)).href);

type Entry = { httpMethod: string; path: string };
type Built = { method: string; url: string };

let DRIVE: Record<string, Entry>;
let buildRequest: (service: string, resource: string, method: string, opts: { params: Record<string, unknown> }) => Built;
beforeAll(async () => {
  DRIVE = ((await plugin("gws-mcp/src/google-api/method-table.ts")) as { METHOD_TABLE: Record<string, { methods: Record<string, Entry> }> }).METHOD_TABLE.drive.methods;
  buildRequest = ((await plugin("gws-mcp/src/google-api/request.ts")) as { buildRequest: typeof buildRequest }).buildRequest;
});

const HELD = ["files.delete", "files.emptyTrash", "drives.delete", "teamdrives.delete"];
/** Drive methods that delete something that is not a file, a folder, or a
 * shared drive: one share, a comment, a reply, one stored revision. */
const LEFT_OUT = ["comments.delete", "permissions.delete", "replies.delete", "revisions.delete"];

const call = (service: unknown, resource: unknown, method: unknown) => ({ service, resource, method });

describe("the list", () => {
  it("names four Drive methods, by resource and method", () => {
    expect(GWS_RUN_DELETES_FOR_GOOD.map(({ service, resource, method }) => `${service} ${resource}.${method}`)).toEqual(HELD.map((key) => `drive ${key}`));
  });

  it("with what it leaves out, is every Drive method the plugin sends as a DELETE", () => {
    const deletes = Object.entries(DRIVE)
      .filter(([, entry]) => entry.httpMethod === "DELETE")
      .map(([key]) => key)
      .sort();
    expect(deletes).toEqual([...HELD, ...LEFT_OUT].sort());
  });

  it("every method on it is in the plugin's table, as a DELETE", () => {
    for (const key of HELD) expect(DRIVE[key]?.httpMethod, key).toBe("DELETE");
  });

  it("holds each one, and none of what is left out", () => {
    for (const { service, resource, method } of GWS_RUN_DELETES_FOR_GOOD) expect(gwsRunDeletesForGood(call(service, resource, method)), `${resource}.${method}`).toBe(true);
    for (const key of LEFT_OUT) {
      const [resource, method] = key.split(".");
      expect(gwsRunDeletesForGood(call("drive", resource, method)), key).toBe(false);
    }
  });
});

describe("what is not one of them", () => {
  it.each([
    ["a Drive read", call("drive", "files", "get")],
    ["a Drive list", call("drive", "files", "list")],
    ["a move to the Trash, which can be taken back", call("drive", "files", "update")],
    ["a copy", call("drive", "files", "copy")],
    ["a Gmail delete, which is another service's", call("gmail", "users.messages", "delete")],
    ["a calendar delete", call("calendar", "events", "delete")],
    ["a method of that name on a service that is not Drive", call("docs", "files", "delete")],
    ["no arguments", {}],
    ["arguments that are not strings", call(["drive"], { r: "files" }, 7)],
    ["a missing method", { service: "drive", resource: "files" }],
    ["not an object", "drive files delete"],
    ["nothing", null],
  ])("%s", (_label, args) => {
    expect(gwsRunDeletesForGood(args)).toBe(false);
  });

  it("reads only the call's own arguments", () => {
    const inherited = Object.create(call("drive", "files", "delete")) as Record<string, unknown>;
    expect(gwsRunDeletesForGood(inherited)).toBe(false);
  });
});

/* Every way of writing the service, the resource, and the method. The
 * plugin resolves them exactly, so most of these it refuses as unknown; the
 * check holds them all the same, and it never misses one the plugin takes. */
const SERVICES = ["drive", "Drive", "DRIVE", " drive", "drive ", "drive/v3", "drive/v2", "drive.v3", "v3/drive", "Drive/V3", "v3", "drivev3", "drive3", ""];
const spellings = (name: string) => [name, name.toUpperCase(), name[0].toUpperCase() + name.slice(1), ` ${name}`, `${name} `, `${name}.`, `.${name}`];

describe.each(GWS_RUN_DELETES_FOR_GOOD)("drive $resource.$method, in every spelling", ({ resource, method }) => {
  const PARAMS = { fileId: "fake-file-id", driveId: "fake-drive-id", teamDriveId: "fake-drive-id" };
  const target = () => DRIVE[`${resource}.${method}`]!;

  /** What the plugin makes of three arguments: the request it would build,
   * or its refusal of a method it does not know. */
  const resolved = (service: string, r: string, m: string): Built | "unknown" => {
    try {
      return buildRequest(service, r, m, { params: PARAMS });
    } catch (err) {
      if ((err as Error).name === "UnknownMethodError") return "unknown";
      throw err;
    }
  };

  const variants: Array<[string, string, string]> = [];
  for (const service of SERVICES) {
    for (const r of [...spellings(resource), `v3.${resource}`, `drive.${resource}`, `${resource}.${method}`, ""]) {
      for (const m of [...spellings(method), `${resource}.${method}`, ""]) variants.push([service, r, m]);
    }
  }

  it("the exact names resolve at the plugin to this DELETE, and are held", () => {
    const built = resolved("drive", resource, method) as Built;
    expect(built.method).toBe("DELETE");
    expect(target().httpMethod).toBe("DELETE");
    expect(gwsRunDeletesForGood(call("drive", resource, method))).toBe(true);
  });

  it("no spelling the plugin resolves gets past the check, and every other spelling is refused by the plugin as unknown", () => {
    let resolvedCount = 0;
    const escaped: string[] = [];
    for (const [service, r, m] of variants) {
      const built = resolved(service, r, m);
      if (built === "unknown") continue;
      resolvedCount += 1;
      // The plugin took it. Whatever Drive DELETE it built must be one the check holds.
      if (built.method === "DELETE" && !gwsRunDeletesForGood(call(service, r, m))) escaped.push(JSON.stringify([service, r, m]));
    }
    expect(escaped).toEqual([]);
    // Only the exact names resolve: one spelling out of all of them.
    expect(resolvedCount).toBe(1);
    expect(variants.length).toBeGreaterThan(900);
  });

  it.each([
    ["another case", "DRIVE", resource.toUpperCase(), method.toUpperCase()],
    ["space around each", " drive ", ` ${resource} `, ` ${method} `],
    ["a version with the service", "drive/v3", resource, method],
    ["a version ahead of the resource", "drive", `v3.${resource}`, method],
    ["the service ahead of the resource", "drive", `drive.${resource}`, method],
    ["the whole key in the method", "drive", "", `${resource}.${method}`],
    ["the whole key in the resource", "drive", `${resource}.${method}`, ""],
    ["a stray dot", "drive", `${resource}.`, `.${method}`],
  ])("%s is held here, though the plugin would refuse it", (_label, service, r, m) => {
    expect(gwsRunDeletesForGood(call(service, r, m))).toBe(true);
    expect(resolved(service, r, m)).toBe("unknown");
  });

  it("a service that is not Drive's, or cannot be placed as Drive's, is not held, and the plugin refuses it before any request", () => {
    for (const service of ["v3", "drivev3", "drive3", "", "docs", "gmail"]) {
      expect(gwsRunDeletesForGood(call(service, resource, method)), service).toBe(false);
      // A real service of another API has no such method; the rest are no service at all.
      expect(resolved(service, resource, method), service).toBe("unknown");
    }
  });

  it("is a call a skill run never makes, by the one reading of that kind", () => {
    expect(neverInSkillRun(GWS_RUN_NAME, call("drive", resource, method))).toBe(true);
    expect(neverInSkillRun(GWS_RUN_NAME, call("drive", "files", "get"))).toBe(false);
    expect(neverInSkillRun(GWS_RUN_NAME)).toBe(false);
    // Only the raw call is read by its arguments.
    expect(neverInSkillRun("gws-mcp__docs_create", call("drive", resource, method))).toBe(false);
    expect(neverInSkillRun("other-mcp__gws_run", call("drive", resource, method))).toBe(false);
  });
});
