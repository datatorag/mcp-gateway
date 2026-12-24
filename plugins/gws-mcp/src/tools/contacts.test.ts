import { describe, expect, it } from "vitest";
import { handleContacts } from "./contacts.js";
import { fakeClient, payload } from "./fake-client.test-helper.js";
import { throwApiError } from "../google-api/direct-transport.js";
import { errorMetaFor } from "../error-meta.js";

describe("contacts_update sends the person etag (SCRUM-319)", () => {
  it("reads the person first and puts its etag in the update body", async () => {
    // updateContact answers 400 for a body with no etag, so every update
    // failed until the read was added.
    const { client, calls } = fakeClient([
      { data: { resourceName: "people/c1", etag: "%EgUBAgMuNxo" } },
      { data: { resourceName: "people/c1", etag: "%EgUBAgMuNyI" } },
    ]);

    const result = await handleContacts(client, "contacts_update", {
      resource_name: "people/c1",
      email: "new@example.com",
      title: "Engineer",
    });

    expect(calls).toEqual([
      {
        service: "people",
        resource: "people",
        method: "get",
        params: {
          resourceName: "people/c1",
          personFields: "emailAddresses,organizations",
        },
      },
      {
        service: "people",
        resource: "people",
        method: "updateContact",
        params: {
          resourceName: "people/c1",
          updatePersonFields: "emailAddresses,organizations",
        },
        jsonBody: {
          etag: "%EgUBAgMuNxo",
          emailAddresses: [{ value: "new@example.com" }],
          organizations: [{ name: undefined, title: "Engineer" }],
        },
      },
    ]);
    expect(payload(result)).toEqual({ resourceName: "people/c1", etag: "%EgUBAgMuNyI" });
  });

  it("surfaces a failed read and sends no update", async () => {
    const { client, calls } = fakeClient([{ throws: "Requested entity was not found." }]);

    await expect(
      handleContacts(client, "contacts_update", { resource_name: "people/c1", name: "Ada Lovelace" })
    ).rejects.toThrow("Requested entity was not found.");

    expect(calls.map((c) => c.method)).toEqual(["get"]);
  });

  it("refuses to update when the read returns no etag", async () => {
    const { client, calls } = fakeClient([{ data: { resourceName: "people/c1" } }]);

    await expect(
      handleContacts(client, "contacts_update", { resource_name: "people/c1", phone: "555 0100" })
    ).rejects.toThrow(/etag/);

    expect(calls.map((c) => c.method)).toEqual(["get"]);
  });
});

describe("contacts_update changes only what it is given", () => {
  const CONTACT = { source: { type: "CONTACT", id: "c1" } };
  const PROFILE = { source: { type: "PROFILE", id: "110" } };
  /** A person as people.get answers it: read-only fields included, and an
   * entry from the person's own Google profile beside the contact's. */
  const person = {
    resourceName: "people/c1",
    etag: "%E1",
    names: [
      { metadata: PROFILE, displayName: "Ada L", givenName: "Ada", familyName: "L" },
      {
        metadata: { primary: true, ...CONTACT },
        displayName: "Dr. Ada Mary Lovelace Jr.",
        displayNameLastFirst: "Lovelace, Dr. Ada Mary, Jr.",
        unstructuredName: "Dr. Ada Mary Lovelace Jr.",
        honorificPrefix: "Dr.",
        givenName: "Ada",
        middleName: "Mary",
        familyName: "Lovelace",
        honorificSuffix: "Jr.",
      },
    ],
    emailAddresses: [
      { metadata: { primary: true, ...CONTACT }, value: "ada@example.com", type: "work", formattedType: "Work" },
      { metadata: CONTACT, value: "home@example.com", type: "home", formattedType: "Home" },
      { metadata: PROFILE, value: "profile@example.com" },
    ],
    phoneNumbers: [
      { metadata: CONTACT, value: "555 0100", canonicalForm: "+15550100", type: "mobile", formattedType: "Mobile" },
      { metadata: CONTACT, value: "555 0101", type: "work", formattedType: "Work" },
    ],
    organizations: [
      { metadata: CONTACT, name: "Acme", title: "Engineer", department: "R&D" },
      { metadata: CONTACT, name: "Old Co", title: "Intern" },
    ],
    biographies: [{ metadata: CONTACT, value: "met in May", contentType: "TEXT_PLAIN" }],
  };
  /** What an update sends to Google, without the etag. */
  async function sent(args: Record<string, unknown>, stored: Record<string, unknown> = person) {
    const { client, calls } = fakeClient([{ data: stored }, { data: {} }]);
    await handleContacts(client, "contacts_update", { resource_name: "people/c1", ...args });
    const { etag, ...fields } = calls[1].jsonBody as Record<string, unknown>;
    expect(etag).toBe("%E1");
    expect((calls[1].params as Record<string, unknown>).updatePersonFields).toBe(Object.keys(fields).join(","));
    // Compared as sent: an undefined key is no key.
    return JSON.parse(JSON.stringify(fields)) as Record<string, unknown>;
  }

  it("a title keeps the company, the department, and the other organization", async () => {
    expect(await sent({ title: "Director" })).toEqual({
      organizations: [
        { name: "Acme", title: "Director", department: "R&D" },
        { name: "Old Co", title: "Intern" },
      ],
    });
  });

  it("a company keeps the title", async () => {
    expect(await sent({ company: "Beta" })).toEqual({
      organizations: [
        { name: "Beta", title: "Engineer", department: "R&D" },
        { name: "Old Co", title: "Intern" },
      ],
    });
  });

  it("an email replaces the first address, keeps its label and the others, and never copies in a profile's", async () => {
    expect(await sent({ email: "new@example.com" })).toEqual({
      emailAddresses: [
        { value: "new@example.com", type: "work" },
        { value: "home@example.com", type: "home" },
      ],
    });
  });

  it("a phone replaces the first number and keeps its label and the others", async () => {
    expect(await sent({ phone: "555 0199" })).toEqual({
      phoneNumbers: [
        { value: "555 0199", type: "mobile" },
        { value: "555 0101", type: "work" },
      ],
    });
  });

  it("notes replace the one note", async () => {
    expect(await sent({ notes: "met in June" })).toEqual({
      biographies: [{ value: "met in June", contentType: "TEXT_PLAIN" }],
    });
  });

  const stored = { honorificPrefix: "Dr.", givenName: "Ada", middleName: "Mary", familyName: "Lovelace", honorificSuffix: "Jr." };
  it.each([
    ["Ada King", { ...stored, familyName: "King" }],
    ["Ada Mary King", { ...stored, familyName: "King" }],
    ["Dr. Ada Mary King, Jr.", { ...stored, familyName: "King" }],
    ["Ada  Byron King ", { ...stored, familyName: "Byron King" }],
    ["Grace Hopper", { ...stored, givenName: "Grace", familyName: "Hopper" }],
  ])("the name %j sets the first and last name and keeps the prefix, middle name, and suffix", async (name, becomes) => {
    // One entry: Google refuses a second name on a contact.
    expect(await sent({ name })).toEqual({ names: [becomes] });
  });

  it("a stored first name of two words is not split when the new name starts with it", async () => {
    const mary = { ...person, names: [{ metadata: CONTACT, givenName: "Mary Ann", familyName: "Smith" }] };
    expect(await sent({ name: "Mary Ann Jones" }, mary)).toEqual({ names: [{ givenName: "Mary Ann", familyName: "Jones" }] });
  });

  it("a name of one word leaves no last name, as before", async () => {
    const plain = { ...person, names: [{ metadata: CONTACT, givenName: "Ada", familyName: "Lovelace" }] };
    expect(await sent({ name: "Ada" }, plain)).toEqual({ names: [{ givenName: "Ada" }] });
  });

  it("a field the contact does not have is added", async () => {
    expect(await sent({ name: "Ada Lovelace", email: "a@example.com", title: "Engineer", notes: "n" }, { etag: "%E1" })).toEqual({
      names: [{ givenName: "Ada", familyName: "Lovelace" }],
      emailAddresses: [{ value: "a@example.com" }],
      organizations: [{ title: "Engineer" }],
      biographies: [{ value: "n", contentType: "TEXT_PLAIN" }],
    });
  });

  it.each([{}, { name: "", email: "" }, { name: "   " }])("a call that names nothing to change (%j) is refused before any request", async (args) => {
    const { client, calls } = fakeClient([]);
    await expect(handleContacts(client, "contacts_update", { resource_name: "people/c1", ...args })).rejects.toThrow(
      /contacts_update: .*name, email, phone, company, title, or notes/
    );
    expect(calls).toHaveLength(0);
  });

  it.each([
    [{ name: "Ada King", phone: 5550100 }, "phone"],
    [{ phone: 5550100 }, "phone"],
    [{ name: "Ada King", email: ["ada@example.com"], title: false }, "email, title"],
  ])("a field that is not text (%j) is refused by name before any request", async (args, named) => {
    const { client, calls } = fakeClient([]);
    await expect(handleContacts(client, "contacts_update", { resource_name: "people/c1", ...args })).rejects.toThrow(
      `contacts_update: ${named} must be text, in quotes. Nothing was changed.`
    );
    expect(calls).toHaveLength(0);
  });

  it("a field given as null counts as not given", async () => {
    const { client, calls } = fakeClient([{ data: { etag: "e1" } }, { data: {} }]);
    await handleContacts(client, "contacts_update", { resource_name: "people/c1", title: "Analyst", phone: null });
    expect(calls[1].jsonBody).toEqual({ etag: "e1", organizations: [{ title: "Analyst" }] });
  });
});

describe("the contact lists page", () => {
  const params = async (tool: string, args: Record<string, unknown>) => {
    const { client, calls } = fakeClient([{ data: { nextPageToken: "n2" } }]);
    const out = payload(await handleContacts(client, tool, args));
    expect(out).toEqual({ nextPageToken: "n2" });
    return calls[0].params as Record<string, unknown>;
  };

  it("contacts_list sends page_token, and none on a call without one", async () => {
    expect(await params("contacts_list", { page_token: "p2" })).toMatchObject({ pageSize: 20, pageToken: "p2" });
    expect(await params("contacts_list", {})).toEqual({
      resourceName: "people/me",
      pageSize: 20,
      personFields: "names,emailAddresses,phoneNumbers,organizations,biographies,metadata",
      sortOrder: "LAST_NAME_ASCENDING",
    });
    expect(await params("contacts_list", { page_token: "" })).not.toHaveProperty("pageToken");
  });

  it.each([
    ["contacts_list", 5000, 1000],
    ["contacts_list", 50, 50],
    ["contacts_list", -3, 1],
    ["contacts_list", 0, 20],
    ["contacts_search", 500, 30],
    ["contacts_search", 25, 25],
    ["contacts_search", undefined, 10],
  ])("%s with max_results %s asks for %s", async (tool, max_results, pageSize) => {
    expect((await params(tool, { query: "a", max_results })).pageSize).toBe(pageSize);
  });
});

/** The text the transport throws for a Google error body, taken from the
 * transport itself so the test cannot drift from what a handler really sees. */
function transportError(status: number, body: unknown): string {
  try {
    throwApiError(status, JSON.stringify(body));
  } catch (err) {
    return (err as Error).message;
  }
}

/** Google's answer when the token lacks the directory scope, in both of its
 * error formats: the newer one names the reason in `details`, the older one
 * in `errors`. The transport keeps whichever it finds as `reason`. */
const SCOPE_403_DETAILS = transportError(403, {
  error: {
    code: 403,
    message: "Request had insufficient authentication scopes.",
    status: "PERMISSION_DENIED",
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }],
  },
});
const SCOPE_403_ERRORS = transportError(403, {
  error: {
    code: 403,
    message: "Request had insufficient authentication scopes.",
    errors: [{ message: "Insufficient Permission", domain: "global", reason: "insufficientPermissions" }],
    status: "PERMISSION_DENIED",
  },
});

const search = (client: Parameters<typeof handleContacts>[0]) =>
  handleContacts(client, "contacts_directory_search", { query: "ada" });

async function thrownBy(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected the call to throw");
}

describe("contacts_directory_search without directory access (SCRUM-422)", () => {
  it.each([
    ["details reason", SCOPE_403_DETAILS],
    ["errors reason", SCOPE_403_ERRORS],
  ])("answers a scope-insufficient 403 (%s) in plain words", async (_label, raw) => {
    const { client } = fakeClient([{ throws: raw }]);
    const message = await thrownBy(search(client));

    expect(message).toMatch(/Google Workspace feature/);
    expect(message).toMatch(/personal Gmail accounts have no directory/i);
    expect(message).toMatch(/does not include directory access/);
    // None of Google's raw JSON reaches the user.
    expect(message).not.toContain("API error");
    expect(message).not.toContain("{");
    expect(message).not.toContain("PERMISSION_DENIED");
    // The gateway replaces any error matching Google's insufficient-scope
    // shapes with a "reconnect" message (SCOPE_ERROR_PATTERNS in the
    // gateway's scope-grant.ts). Reconnecting cannot help here, since the
    // directory scope is never requested, so the words must not match it.
    expect(message).not.toMatch(/insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficientPermissions/i);
    // Read by end users; this repo's copy carries no em-dashes.
    expect(message).not.toContain(String.fromCharCode(0x2014));
    // No promise of a fix: reconnecting does not add the scope today.
    expect(message).not.toMatch(/reconnect|try again|soon/i);
  });

  it("is the connector's limit, not the caller's mistake, so it is not metered", async () => {
    const { client } = fakeClient([{ throws: SCOPE_403_DETAILS }]);
    const err = await search(client).then(() => undefined, (e: unknown) => e);
    expect(errorMetaFor(err)).toEqual({ kind: "crash" });
  });

  it("leaves a 500 as it was", async () => {
    const raw = transportError(500, { error: { code: 500, message: "Internal error encountered.", status: "INTERNAL" } });
    const { client } = fakeClient([{ throws: raw }]);
    expect(await thrownBy(search(client))).toBe(raw);
  });

  it("leaves a 403 with a different reason as it was", async () => {
    const raw = transportError(403, {
      error: { code: 403, message: "The caller does not have permission", status: "PERMISSION_DENIED" },
    });
    const { client } = fakeClient([{ throws: raw }]);
    expect(await thrownBy(search(client))).toBe(raw);
  });

  it("leaves the same 403 on another contacts tool as it was", async () => {
    const { client } = fakeClient([{ throws: SCOPE_403_DETAILS }]);
    const message = await thrownBy(handleContacts(client, "contacts_search", { query: "ada" }));
    expect(message).toBe(SCOPE_403_DETAILS);
  });
});
