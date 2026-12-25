import type { GwsClient } from "../gws-client.js";
import { textResponse } from "./response.js";
import { googleTypeFor } from "./office-files.js";
import { GwsApiError, reworded } from "../google-api/errors.js";
import { errorMetaFor } from "../error-meta.js";

/** The answer waits for the temporary copy's delete, so a slow one is given
 * up on well before the default timeout. */
const TEMP_DELETE_TIMEOUT_MS = 5_000;

/** Drive's permanent delete: it skips the Trash and, on a folder, deletes
 * what is in it. It has two callers: `removeTempCopy`, for the temporary
 * copy `drive_read_file` made itself, and `deleteTrashedDriveFile`, the one
 * path that sends it for an id a caller supplied, a file's or a folder's,
 * after the checks there.
 * The exception is `gws_run`, the raw call, which can send it and can empty
 * the Trash. Lives here rather than in response.ts so the response module
 * stays pure formatting and anyone auditing what can delete files finds
 * every path in one place. */
function deleteDriveFile(client: GwsClient, fileId: unknown, timeoutMs?: number) {
  return client.api("drive", "files", "delete", {
    params: { fileId, supportsAllDrives: true },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

/** Deletes `drive_read_file`'s temporary copy. False when Drive did not
 * confirm it is gone: refused, unreachable, or too slow. Never throws, so a
 * cleanup cannot fail a read. */
export async function removeTempCopy(client: GwsClient, fileId: string): Promise<boolean> {
  try {
    await deleteDriveFile(client, fileId, TEMP_DELETE_TIMEOUT_MS);
    return true;
  } catch (err) {
    return err instanceof GwsApiError && err.status === 404;
  }
}

export const GOOGLE_FOLDER = "application/vnd.google-apps.folder";

/** What `deleteTrashedDriveFile` reads before it deletes: what the item is,
 * whether it is in the Trash and was put there itself, where it is, and
 * whether the account may delete it. */
const DELETE_CHECK_FIELDS = "id,name,mimeType,trashed,explicitlyTrashed,driveId,capabilities(canDelete)";

/** What the answer says went with a deleted folder. Google's reference for
 * `files.delete` says "If the target is a folder, all descendants owned by
 * the user are also deleted", so an item in the folder that someone else
 * owns is not deleted; the same page says an item whose last parent is
 * deleted is placed under its owner's root. Nothing here lists or counts
 * the contents, which would be a request per item. */
export const FOLDER_CONTENTS_NOTE =
  "Drive deletes with a folder every item in it that this account owns. " +
  "An item in it that someone else owns is not deleted and stays with its owner. The contents were not listed or counted.";

/** The same for a folder in a shared drive, where items belong to the drive
 * and not to an account: the reference states the rule only for items the
 * user owns, so the answer claims no more. */
export const SHARED_DRIVE_FOLDER_CONTENTS_NOTE =
  "This folder was in a shared drive. Google's reference says a deleted folder takes with it the items in it that the account owns, " +
  "and does not say what that means for items a shared drive owns. The contents were not listed or counted.";

/** A refusal of `drive_delete_trashed_file`: the request is not sent. A
 * plain Error, which `error-meta.ts` reports as the plugin refusing the
 * request, never as a failure of Drive's. */
function refuseDelete(sentence: string): never {
  throw new Error(`drive_delete_trashed_file: ${sentence}`);
}

/** Whether two names that are not equal become equal under a Unicode
 * normalization: one form of an accented letter against another (NFC), or a
 * full-width or other compatibility character against the plain one (NFKC).
 * Such a pair can print as the same name twice. The compare that decides the
 * delete stays exact; this only adds a sentence to the refusal. */
function differOnlyInForm(name: string, expected: unknown): boolean {
  if (typeof expected !== "string" || name === expected) return false;
  return name.normalize("NFC") === expected.normalize("NFC") || name.normalize("NFKC") === expected.normalize("NFKC");
}

/** Whether a failed request got no answer from Drive: it timed out, or the
 * connection failed. Read from what `error-meta.ts` reports for the error,
 * so it follows the transport's own classes: `unreachable`, or `transient`
 * with no status. A status means Drive, or something in front of it,
 * answered. */
function gotNoAnswer(err: unknown): boolean {
  const meta = errorMetaFor(err);
  return meta.kind === "unreachable" || (meta.kind === "transient" && meta.status === undefined);
}

/**
 * Deletes one Drive file or folder for good, and only an item that was
 * itself moved to the Trash: `drive_delete_trashed_file`. The account cannot
 * take the delete back, so it reads the item first and refuses, with nothing
 * deleted, an item that is not in the Trash, an item that is in the Trash
 * only because a folder it is in was trashed, an item not named
 * `expectedName` (compared exactly), and an item Drive says the account may
 * not delete.
 *
 * One rule for a file and a folder: the item named is the item that was
 * trashed. Drive reports two fields. `trashed` is true for an item trashed
 * itself and for one inside a trashed folder; `explicitlyTrashed` is true
 * only for the first. Both must be true. So a folder is deleted only when
 * someone trashed that folder, and a file inside a trashed folder goes when
 * the folder is deleted, never by being named on its own, which would
 * change what a restore of the folder brings back. An item for which Drive
 * reports no `explicitlyTrashed` is refused too.
 *
 * A folder goes with the items in it that the account owns
 * (`FOLDER_CONTENTS_NOTE`). The answer says so and lists nothing.
 *
 * The delete follows the read with nothing between them. Drive has no
 * conditional delete, so a restore by someone else between the two requests
 * is not seen.
 *
 * A delete that gets no answer (a timeout, a failed connection) may have
 * happened, and is never sent again. Its error says the item may or may not
 * be gone. A refusal Drive answered with keeps Drive's words.
 */
export async function deleteTrashedDriveFile(client: GwsClient, fileId: string, expectedName: unknown) {
  const file = await getDriveFileMeta<{
    id?: string;
    name?: unknown;
    mimeType?: string;
    trashed?: boolean;
    explicitlyTrashed?: boolean;
    driveId?: string;
    capabilities?: { canDelete?: boolean };
  }>(client, fileId, DELETE_CHECK_FIELDS);
  const name = typeof file.name === "string" ? file.name : null;
  const called = name === null ? "This item" : JSON.stringify(name);
  const kind = file.mimeType === GOOGLE_FOLDER ? "folder" : "file";

  if (file.trashed !== true) {
    refuseDelete(`${called} is not in the Trash, so nothing was deleted. drive_trash_file moves it to the Trash first.`);
  }
  if (file.explicitlyTrashed === false) {
    refuseDelete(
      `${called} is in the Trash only because a folder it is in was trashed, so nothing was deleted. ` +
        "This tool deletes an item that was itself moved to the Trash: the folder that was trashed, or this item once it is trashed itself."
    );
  }
  if (file.explicitlyTrashed !== true) {
    refuseDelete(`Drive did not report whether ${called} was itself moved to the Trash, so nothing was deleted.`);
  }
  if (name === null) {
    refuseDelete("Drive reported no name for this item, so expected_name could not be checked. Nothing was deleted.");
  }
  if (name !== expectedName) {
    refuseDelete(
      `expected_name does not match. The ${kind} with this id is named ${called}, ` +
        `and expected_name was ${JSON.stringify(expectedName)}. Nothing was deleted.` +
        (differOnlyInForm(name, expectedName) ? " The two names differ only in characters that look alike." : "")
    );
  }
  // Drive reports the capability and not why, so the cause is the usual one
  // and is worded as that.
  if (file.capabilities?.canDelete === false) {
    refuseDelete(
      `Drive reports that this account may not delete ${called} for good, so nothing was deleted. ` +
        (file.driveId
          ? "It is in a shared drive, where that usually means the account is not a manager of the drive."
          : "It is not in a shared drive, where that usually means the account is not its owner.")
    );
  }

  try {
    await deleteDriveFile(client, fileId);
  } catch (err) {
    // A delete with no answer may have happened. The same error, in words
    // that say so: its class still says the failure was not the caller's.
    if (!gotNoAnswer(err)) throw err;
    throw reworded(
      err,
      () =>
        `drive_delete_trashed_file: Drive did not answer the delete, so ${called} may or may not have been deleted. ` +
        "drive_get_file shows whether it still exists."
    );
  }
  return {
    id: file.id ?? fileId,
    name,
    deleted: true,
    kind,
    ...(kind === "folder" ? { folder_contents: file.driveId ? SHARED_DRIVE_FOLDER_CONTENTS_NOTE : FOLDER_CONTENTS_NOTE } : {}),
  };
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
