import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { withRoute } from "@/lib/with-route";
import {
  flattenToolResult,
  parseNamespacedName,
  stripAccountArg,
  ToolCallError,
} from "@/gateway/playground/tools";
import { callAsToolTester } from "@/gateway/playground/tool-tester";
import { logAndGenericError } from "@/lib/errors";

// POST /api/playground/call: the connections page's tool tester. The call
// goes through the CallTool dispatch every other call goes through
// (playground/tool-tester.ts); this route keeps the page's contract.
export const POST = withRoute(async (userId, request) => {
  const body = (await request.json()) as {
    tool: string;
    arguments?: Record<string, unknown>;
  };

  const { tool: namespacedName, arguments: rawArgs = {} } = body;

  if (!namespacedName) {
    return NextResponse.json(
      { error: "Missing tool parameter" },
      { status: 400 }
    );
  }
  // A tool's arguments are an object of named values; anything else is
  // refused here, before any dispatch.
  if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return NextResponse.json(
      { error: "The arguments must be an object of named values." },
      { status: 400 }
    );
  }

  try {
    // Plugin tools only: a name with no namespace (a built-in) is refused here.
    parseNamespacedName(namespacedName);
    // The tester has no account picker and shows no account, so it always
    // runs as the service's default account: any `account` is dropped.
    const result = await callAsToolTester(db, userId, namespacedName, stripAccountArg(rawArgs));
    const { text, isError } = flattenToolResult(result);
    return NextResponse.json({
      result: { content: [{ type: "text", text }], isError },
    });
  } catch (error) {
    if (error instanceof ToolCallError) {
      // ToolCallError carries a deliberately client-safe message + status.
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }
    // Unknown failure: log the real error, never leak internals to the client.
    return NextResponse.json(
      { error: logAndGenericError("[playground] tool call failed", error) },
      { status: 500 }
    );
  }
});
