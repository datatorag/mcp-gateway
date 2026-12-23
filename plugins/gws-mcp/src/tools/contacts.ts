import type { GwsClient } from "../gws-client.js";
import { CREATE, MUTATE, READ, ToolDef } from "./annotations.js";
import { ConnectorFaultError } from "../connector-fault.js";
import { pageSize } from "./page-size.js";
import { jsonResponse, deleteResponse } from "./response.js";

/** The most Google returns: a page of connections, and a whole search, which
 * has no pages (searchContacts takes no page token). */
const CONTACTS_PAGE_MAX = 1000;
const CONTACTS_SEARCH_MAX = 30;

export const contactsTools: ToolDef[] = [
  {
    name: "contacts_search",
    description:
      "Search Google Contacts by name, email, or phone number. Returns matching contacts with their details.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search query (name, email, phone number, or company name)",
        },
        max_results: {
          type: "number",
          description: `Maximum number of contacts to return (default: 10, at most ${CONTACTS_SEARCH_MAX}). Google's contact search has no further pages.`,
        },
      },
      required: ["query"],
    },
    annotations: READ("Search contacts"),
  },
  {
    name: "contacts_get",
    description:
      "Get full details of a specific contact by their resource name.",
    inputSchema: {
      type: "object",
      properties: {
        resource_name: {
          type: "string",
          description:
            "Contact resource name (e.g., \"people/c1234567890\")",
        },
      },
      required: ["resource_name"],
    },
    annotations: READ("Get contact"),
  },
  {
    name: "contacts_list",
    description:
      "List contacts from the user's Google Contacts, by last name. Returns names, emails, phone numbers, and organizations, one page at a time: nextPageToken in the answer means there are more, and page_token reads them.",
    inputSchema: {
      type: "object",
      properties: {
        max_results: {
          type: "number",
          description: `Maximum number of contacts to return in one page (default: 20, at most ${CONTACTS_PAGE_MAX})`,
        },
        page_token: {
          type: "string",
          description:
            "The nextPageToken of an earlier answer. Returns the page after it; max_results is the same as in that call.",
        },
      },
      required: [],
    },
    annotations: READ("List contacts"),
  },
  {
    name: "contacts_create",
    description: "Create a new contact in Google Contacts.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Full name of the contact",
        },
        email: {
          type: "string",
          description: "Email address",
        },
        phone: {
          type: "string",
          description: "Phone number",
        },
        company: {
          type: "string",
          description: "Company or organization name",
        },
        title: {
          type: "string",
          description: "Job title",
        },
        notes: {
          type: "string",
          description: "Notes about the contact",
        },
      },
      required: ["name"],
    },
    annotations: CREATE("Create contact"),
  },
  {
    name: "contacts_update",
    description:
      "Update an existing contact. Only provided fields are changed. A name sets the first and last name; a stored prefix, middle name, or suffix it does not mention is kept. An email or phone replaces the first stored one and keeps its label and the others. A company or title changes the first stored organization and keeps the rest of it. A call with no field to change is refused.",
    inputSchema: {
      type: "object",
      properties: {
        resource_name: {
          type: "string",
          description:
            "Contact resource name (e.g., \"people/c1234567890\")",
        },
        name: {
          type: "string",
          description: "Updated full name",
        },
        email: {
          type: "string",
          description: "Updated email address",
        },
        phone: {
          type: "string",
          description: "Updated phone number",
        },
        company: {
          type: "string",
          description: "Updated company name",
        },
        title: {
          type: "string",
          description: "Updated job title",
        },
        notes: {
          type: "string",
          description: "Updated notes",
        },
      },
      required: ["resource_name"],
    },
    annotations: MUTATE("Update contact"),
  },
  {
    name: "contacts_delete",
    description: "Delete a contact from Google Contacts.",
    inputSchema: {
      type: "object",
      properties: {
        resource_name: {
          type: "string",
          description:
            "Contact resource name (e.g., \"people/c1234567890\")",
        },
      },
      required: ["resource_name"],
    },
    annotations: MUTATE("Delete contact"),
  },
  {
    name: "contacts_directory_search",
    description:
      "Search the company's Google Workspace directory (all users in the organization). Useful for finding colleagues' contact info.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query (name, email, or department)",
        },
        max_results: {
          type: "number",
          description: "Maximum number of results (default: 10)",
        },
      },
      required: ["query"],
    },
    annotations: READ("Search company directory"),
  },
];

/** What contacts_directory_search answers when Google refuses the token for
 * scope (SCRUM-422). searchDirectoryPeople accepts only the directory.readonly
 * scope, which the gateway does not request, so every call was a raw 403. A
 * reconnect would not add the scope, so the words promise nothing. They also
 * must not match the gateway's insufficient-scope patterns, or the gateway
 * swaps them for its reconnect message. */
export const NO_DIRECTORY_ACCESS =
  "contacts_directory_search: searching an organization directory is a Google Workspace feature, " +
  "and personal Gmail accounts have no directory. This connection's Google grant does not include " +
  "directory access, so the search could not run.";

/** Google's scope refusal as the transport throws it:
 * `API error: {"error":{"code":403,"message":"…","reason":"…"}}`, where
 * `reason` is ACCESS_TOKEN_SCOPE_INSUFFICIENT in Google's newer error format
 * and insufficientPermissions in the older one. Any other error, including a
 * 403 for another reason, is not this. */
function isScopeInsufficient(err: unknown): boolean {
  const text = err instanceof Error ? err.message : String(err);
  const prefix = "API error: ";
  if (!text.startsWith(prefix)) return false;
  let e: { code?: unknown; message?: unknown; reason?: unknown } | undefined;
  try {
    e = (JSON.parse(text.slice(prefix.length)) as { error?: typeof e }).error;
  } catch {
    return false;
  }
  if (e?.code !== 403) return false;
  return (
    e.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT" ||
    e.reason === "insufficientPermissions" ||
    (typeof e.message === "string" && /insufficient authentication scopes/i.test(e.message))
  );
}

export const PERSON_FIELDS =
  "names,emailAddresses,phoneNumbers,organizations,biographies,metadata";

function buildPersonBody(args: Record<string, unknown>) {
  const body: Record<string, unknown> = {};

  if (args.name) {
    const parts = (args.name as string).split(" ");
    body.names = [
      {
        givenName: parts[0],
        familyName: parts.slice(1).join(" ") || undefined,
      },
    ];
  }
  if (args.email) {
    body.emailAddresses = [{ value: args.email }];
  }
  if (args.phone) {
    body.phoneNumbers = [{ value: args.phone }];
  }
  if (args.company || args.title) {
    body.organizations = [
      {
        name: args.company || undefined,
        title: args.title || undefined,
      },
    ];
  }
  if (args.notes) {
    body.biographies = [{ value: args.notes, contentType: "TEXT_PLAIN" }];
  }

  return body;
}

/** The People field each argument of contacts_update changes. */
const FIELD_OF: Record<string, string> = {
  name: "names",
  email: "emailAddresses",
  phone: "phoneNumbers",
  company: "organizations",
  title: "organizations",
  notes: "biographies",
};
/** Google refuses a second entry in these on a contact. */
const ONE_ENTRY = new Set(["names", "biographies"]);

type Entry = Record<string, unknown> & { metadata?: { source?: { type?: string } } };

/** The entries of a field that are the contact's own, without what Google
 * only reports. A person who has a Google account also carries entries from
 * their profile, and writing those back would copy them into the contact. */
function ownEntries(person: Record<string, unknown>, field: string): Array<Record<string, unknown>> {
  return ((person[field] as Entry[] | undefined) ?? [])
    .filter((entry) => (entry.metadata?.source?.type ?? "CONTACT") === "CONTACT")
    .map(({ metadata: _metadata, formattedType: _formattedType, canonicalForm: _canonicalForm, ...entry }) => entry);
}

const wordsOf = (text: unknown): string[] => (typeof text === "string" ? text.trim().split(/\s+/).filter(Boolean) : []);

/** A stored name with its first and last name set from a full name. The parts
 * the new name repeats (a prefix, a two-word first name, a middle name, a
 * suffix) are recognized, so they do not end up in the last name as well; the
 * parts it does not mention stay. */
function renamed(stored: Record<string, unknown>, fullName: string): Record<string, unknown> {
  // Google builds these from the parts.
  const { displayName: _d, displayNameLastFirst: _l, unstructuredName: _u, ...parts } = stored;
  let words = wordsOf(fullName);
  /** How many words `part` takes at the start, when something follows it. */
  const leading = (part: unknown) => {
    const own = wordsOf(part);
    return own.length < words.length && own.every((w, i) => w === words[i]) ? own.length : 0;
  };
  words = words.slice(leading(parts.honorificPrefix));
  const suffix = wordsOf(parts.honorificSuffix).join(" ");
  if (suffix && words.length > 1 && words.at(-1) === suffix) {
    words = words.slice(0, -1);
    words.push(words.pop()!.replace(/,$/, ""));
  }
  const given = leading(parts.givenName) || 1;
  const givenName = words.slice(0, given).join(" ");
  words = words.slice(given);
  words = words.slice(leading(parts.middleName));
  return { ...parts, givenName, familyName: words.join(" ") || undefined };
}

/** The fields an update sends: Google replaces each field named whole, so
 * the one thing given is merged into what is stored. */
function mergedFields(args: Record<string, unknown>, person: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const change = (field: string, to: (first: Record<string, unknown>) => Record<string, unknown>) => {
    const [first = {}, ...others] = ownEntries(person, field);
    body[field] = [to(first), ...(ONE_ENTRY.has(field) ? [] : others)];
  };
  if (args.name) change("names", (first) => renamed(first, args.name as string));
  if (args.email) change("emailAddresses", (first) => ({ ...first, value: args.email }));
  if (args.phone) change("phoneNumbers", (first) => ({ ...first, value: args.phone }));
  if (args.company || args.title) {
    change("organizations", (first) => ({
      ...first,
      ...(args.company ? { name: args.company } : {}),
      ...(args.title ? { title: args.title } : {}),
    }));
  }
  if (args.notes) change("biographies", (first) => ({ ...first, value: args.notes, contentType: "TEXT_PLAIN" }));
  return body;
}

export async function handleContacts(
  client: GwsClient,
  toolName: string,
  args: Record<string, unknown>
) {
  switch (toolName) {
    case "contacts_search": {
      const result = await client.api("people", "people", "searchContacts", {
        params: {
          query: args.query,
          pageSize: pageSize(args.max_results, 10, CONTACTS_SEARCH_MAX),
          readMask: PERSON_FIELDS,
        },
      });
      return jsonResponse(result.data);
    }

    case "contacts_get": {
      const result = await client.api("people", "people", "get", {
        params: {
          resourceName: args.resource_name,
          personFields: PERSON_FIELDS,
        },
      });
      return jsonResponse(result.data);
    }

    case "contacts_list": {
      const result = await client.api("people", "people.connections", "list", {
        params: {
          resourceName: "people/me",
          pageSize: pageSize(args.max_results, 20, CONTACTS_PAGE_MAX),
          personFields: PERSON_FIELDS,
          sortOrder: "LAST_NAME_ASCENDING",
          ...(args.page_token ? { pageToken: args.page_token } : {}),
        },
      });
      return jsonResponse(result.data);
    }

    case "contacts_create": {
      const result = await client.api("people", "people", "createContact", {
        jsonBody: buildPersonBody(args),
      });
      return jsonResponse(result.data);
    }

    case "contacts_update": {
      // The gateway checks names, not values. A number left out in silence
      // would read as a field that was changed.
      const notText = Object.keys(FIELD_OF).filter((arg) => args[arg] != null && typeof args[arg] !== "string");
      if (notText.length > 0) {
        throw new Error(`contacts_update: ${notText.join(", ")} must be text, in quotes. Nothing was changed.`);
      }
      const given = Object.keys(FIELD_OF).filter((arg) => typeof args[arg] === "string" && (args[arg] as string).trim() !== "");
      if (given.length === 0) {
        throw new Error("contacts_update: give at least one of name, email, phone, company, title, or notes. Nothing was changed.");
      }
      const updateFields = [...new Set(given.map((arg) => FIELD_OF[arg]))].join(",");

      // The stored fields, to change one part of and send back whole, and the
      // etag updateContact refuses a body without (SCRUM-319). A failed read
      // throws before any write.
      const current = await client.api("people", "people", "get", {
        params: { resourceName: args.resource_name, personFields: updateFields },
      });
      const etag = (current.data as { etag?: string } | undefined)?.etag;
      if (!etag) {
        throw new Error(
          `Could not read the etag of ${args.resource_name}; the contact was not updated.`
        );
      }

      const result = await client.api("people", "people", "updateContact", {
        params: {
          resourceName: args.resource_name,
          updatePersonFields: updateFields,
        },
        jsonBody: {
          etag,
          ...mergedFields(Object.fromEntries(given.map((arg) => [arg, args[arg]])), current.data as Record<string, unknown>),
        },
      });
      return jsonResponse(result.data);
    }

    case "contacts_delete": {
      await client.api("people", "people", "deleteContact", {
        params: { resourceName: args.resource_name },
      });
      return deleteResponse("Contact");
    }

    case "contacts_directory_search": {
      let result;
      try {
        result = await client.api("people", "people", "searchDirectoryPeople", {
          params: {
            query: args.query,
            pageSize: (args.max_results as number) || 10,
            readMask: PERSON_FIELDS,
            sources: "DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE",
          },
        });
      } catch (err) {
        // No call can succeed, so it is the connector's limit, not a mistake
        // of the caller's.
        if (isScopeInsufficient(err)) throw new ConnectorFaultError(NO_DIRECTORY_ACCESS);
        throw err;
      }
      return jsonResponse(result.data);
    }

    default:
      throw new Error(`Unknown Contacts tool: ${toolName}`);
  }
}
