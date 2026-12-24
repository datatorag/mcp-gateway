/**
 * Why a connector fault happened, as a code from a closed list. The gateway
 * puts it on the `tool_call` analytics event as `failure_reason`, so it is a
 * fixed code we chose and never words from Google. A new reason is added
 * here and to the gateway's own list (`FAILURE_REASONS` in
 * `apps/gateway/src/gateway/usage/classify.ts`); the gateway drops a reason
 * it does not know.
 *
 *   unsupported_type     a file drive_read_file does not read
 *   response_too_large   an answer larger than one call may return
 */
export const FAILURE_REASONS = ["unsupported_type", "response_too_large"] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** A deliberate throw that is the connector's fault or its limit, not the
 * caller's bad input: notion-mcp's copy has it for a request the connector
 * built and the provider refused (SCRUM-519), and here it is a file the tool
 * does not read (`UnreadableFileError` in `tools/drive.ts`) and an answer
 * over the size limit (`ResponseTooLargeError` in `google-api/errors.ts`).
 * Reported as `crash` with its reason, so the gateway never meters it. A
 * limit none of the codes names has no reason (a directory search without
 * directory access, in `tools/contacts.ts`).
 *
 * In a module of its own, with no imports, because the transport's errors
 * extend it and `error-meta.ts` imports the transport's errors. */
export class ConnectorFaultError extends Error {
  constructor(
    message: string,
    readonly reason?: FailureReason
  ) {
    super(message);
    this.name = "ConnectorFaultError";
  }
}
