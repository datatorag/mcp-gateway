import { notConnectedMarkOf, type NotConnectedMark } from "../not-connected";

/**
 * What a scheduled run needs to know about one tool call, read from the
 * UNCAPPED result the gateway's MCP server answered (SCRUM-225).
 *
 * The agent's tool wrapper caps a result for the model, and an oversized
 * one collapses to text with no `_meta`. So the wrapper reads the record
 * first and keeps it beside the capped result, keyed by the call's id, in
 * the map a skill run puts on its request context; the engine reads it back.
 * The model sees the capped result only, as it always did.
 */
export type CallRecord = {
  /** The gateway's own not-connected mark, or null. */
  mark: NotConnectedMark | null;
};

export function callRecordOf(result: unknown): CallRecord {
  return { mark: notConnectedMarkOf(result) };
}
