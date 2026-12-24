import type { GwsClient } from "../gws-client.js";
import { textResponse } from "./response.js";
import { googleTypeFor } from "./office-files.js";
import { GwsApiError } from "../google-api/errors.js";

/** The answer waits for the temporary copy's delete, so a slow one is given
 * up on well before the default timeout. */
const TEMP_DELETE_TIMEOUT_MS = 5_000;

/** Drive's permanent delete: it skips the Trash and, on a folder, deletes
 * what is in it. Its one caller is `drive_read_file`, removing the temporary
 * copy it made itself; no dedicated tool sends it for an id a caller
 * supplied. The exception is `gws_run`, the raw call, which can send it and
 * can empty the Trash. Lives here rather than in response.ts so the response
 * module stays pure formatting and anyone auditing what can delete files
 * finds every path in one place. */
function deleteDriveFile(client: GwsClient, fileId: unknown) {
  return client.api("drive", "files", "delete", {
    params: { fileId, supportsAllDrives: true },
    timeoutMs: TEMP_DELETE_TIMEOUT_MS,
  });
}

/** Deletes `drive_read_file`'s temporary copy. False when Drive did not
 * confirm it is gone: refused, unreachable, or too slow. Never throws, so a
 * cleanup cannot fail a read. */
export async function removeTempCopy(client: GwsClient, fileId: string): Promise<boolean> {
  try {
    await deleteDriveFile(client, fileId);
    return true;
  } catch (err) {
    return err instanceof GwsApiError && err.status === 404;
  }
}

/** The one move to the Trash: `files.update` writing `trashed` and no other
 * field, so nothing else about the file changes. `drive_trash_file` and the
 * Docs, Sheets, and Slides delete tools all send this request. */
export function trashDriveFile(client: GwsClient, fileId: unknown) {
  return client.api("drive", "files", "update", {
    params: { fileId, supportsAllDrives: true, fields: "id,name,trashed" },
    jsonBody: { trashed: true },
  });
}

/** The one `files.copy` call, for the same reason as `deleteDriveFile`:
 * `drive_copy_file` and `drive_read_file`'s Office conversion had each
 * written their own and they had already diverged (one asked for `fields`,
 * the other did not). `fields` stays optional so a caller that wants Drive's
 * default response shape keeps getting it — the conversion path relies on
 * that, and it is the request that must not change out from under it. */
export function copyDriveFile(
  client: GwsClient,
  fileId: unknown,
  body: Record<string, unknown>,
  fields?: string,
  ocrLanguage?: string
) {
  return client.api("drive", "files", "copy", {
    params: {
      fileId,
      supportsAllDrives: true,
      ...(fields ? { fields } : {}),
      ...(ocrLanguage ? { ocrLanguage } : {}),
    },
    jsonBody: body,
  });
}

/** One Drive file's metadata, the fields named. The one `files.get` for the
 * cases that only need to know about a file (SCRUM-455): its type before a
 * conversion, or what a Google API refused. */
export async function getDriveFileMeta<T = Record<string, unknown>>(
  client: GwsClient,
  fileId: unknown,
  fields: string
): Promise<T> {
  const res = await client.api("drive", "files", "get", {
    params: { fileId, fields, supportsAllDrives: true },
  });
  return (res.data ?? {}) as T;
}

/** What `convertCopy` says when the file is not an Office file. A fixed
 * phrase: the type Drive reports can be set by whoever uploaded the file. */
export const NOT_CONVERTIBLE =
  "convert copies an Excel, Word or PowerPoint file as a Google file; this file is of another type, so nothing was copied.";

/**
 * Copies an Office file as the Google type it converts to (SCRUM-455): read
 * the source's type unless the caller already holds it, pick the target, copy
 * with the target as the copy's mimeType. `drive_copy_file` with convert and
 * `drive_read_file`'s temporary copy are both this.
 */
export async function convertCopy(
  client: GwsClient,
  fileId: unknown,
  body: Record<string, unknown>,
  fields?: string,
  sourceType?: string,
  ocrLanguage?: string
) {
  const type = sourceType ?? (await getDriveFileMeta<{ mimeType?: string }>(client, fileId, "mimeType")).mimeType;
  const target = googleTypeFor(type);
  if (!target) throw new Error(NOT_CONVERTIBLE);
  return copyDriveFile(client, fileId, { ...body, mimeType: target }, fields, ocrLanguage);
}

/** `drive_read_file`'s temporary Google copy of an Office file. It goes to
 * the account's own My Drive: with no parent named, Drive puts a copy beside
 * the original, where everyone who shares that folder sees it. An account
 * with no storage left cannot hold it, so only then is it made beside the
 * original, where a shared drive's own storage holds it. */
export async function makeTempCopy(client: GwsClient, fileId: string, name: string, sourceType: string) {
  const body = { name: `${name} [MCP temp]` };
  try {
    return await convertCopy(client, fileId, { ...body, parents: ["root"] }, undefined, sourceType);
  } catch (err) {
    if (!(err instanceof GwsApiError && err.status === 403 && err.reason === "storageQuotaExceeded")) throw err;
    return convertCopy(client, fileId, body, undefined, sourceType);
  }
}

/** The trash-and-confirm shape shared by docs_delete, sheets_delete, and
 * slides_delete: the file goes to the Trash, where it can be restored, and
 * the answer is one line that says so. */
export async function trashDriveFileResponse(
  client: GwsClient,
  fileId: unknown,
  entityName: string
) {
  await trashDriveFile(client, fileId);
  return textResponse(`${entityName} moved to the Trash.`);
}
