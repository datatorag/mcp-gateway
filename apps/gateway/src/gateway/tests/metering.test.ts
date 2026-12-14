import { describe, expect, it } from "vitest";
import { meteringOf } from "./metering";
import { PLUGIN_ERROR_META_KEY } from "../usage/classify";

const failed = (meta: unknown) => ({
  content: [{ type: "text", text: "Error: words for a person" }],
  isError: true,
  _meta: { [PLUGIN_ERROR_META_KEY]: meta },
});

describe("meteringOf: what the dispatch records for a plugin result", () => {
  it("a connector limit is a server error, not metered, with its reason", () => {
    expect(meteringOf("gws-mcp__drive_read_file", failed({ kind: "crash", reason: "unsupported_type" }))).toEqual({
      status: "server_error",
      meter: false,
      failureReason: "unsupported_type",
    });
  });

  it("the caller's own refusal is a metered user error with no reason", () => {
    expect(meteringOf("gws-mcp__drive_read_file", failed({ kind: "refused" }))).toEqual({
      status: "user_error",
      meter: true,
      failureReason: null,
    });
  });

  it("an error with no statement from the plugin is metered: a missing field is not a pass", () => {
    expect(meteringOf("gws-mcp__drive_read_file", { content: [], isError: true })).toEqual({
      status: "user_error",
      meter: true,
      failureReason: null,
    });
  });

  it("a success is metered and has no reason, whatever its _meta says", () => {
    expect(meteringOf("gws-mcp__drive_read_file", { ...failed({ kind: "crash", reason: "unsupported_type" }), isError: false })).toEqual({
      status: "success",
      meter: true,
      failureReason: null,
    });
  });
});
