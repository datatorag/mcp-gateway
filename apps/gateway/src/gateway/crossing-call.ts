import { CROSSING_CALL_TIMEOUT_MS, filePathsFor } from "./file-crossing";
import { DOWNLOAD_TOOL } from "./file-download";

/**
 * The request options for one in-process tool call (the agent's and the
 * test runner's): the crossing timeout for a call that moves a file, and
 * nothing, so the SDK's default (60 s), for every other call.
 *
 * A call moves a file when it carries file references to a consuming tool or
 * an email's attachments (`filePathsFor`), or when it is the download link
 * tool, which reads the file once. Such a call has the crossing's own 60 s
 * transfer deadline inside it, after the token and scope steps, so it is
 * given `CROSSING_CALL_TIMEOUT_MS`, which outlasts that deadline: a slow
 * transfer then answers in the crossing's words instead of as a timeout of
 * the call while the file still lands.
 */
export function crossingCallOptions(name: string, args: Record<string, unknown>): { timeout: number } | undefined {
  return name === DOWNLOAD_TOOL || filePathsFor(name, args) ? { timeout: CROSSING_CALL_TIMEOUT_MS } : undefined;
}
