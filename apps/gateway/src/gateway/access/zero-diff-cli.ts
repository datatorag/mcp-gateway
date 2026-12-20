/**
 * `node dist/access-zero-diff.js`: today's access decisions against the
 * rules of the code before the access view, for every user in the database
 * (`zero-diff.ts`). Read only; prints counts only; exits 0 when no user
 * differs unexpectedly, 1 when one does, and 2 when the run itself fails.
 *
 * Its own entry, like `dist/tokens.js`, so it runs whenever it is started
 * and never on an import.
 */
import { getDb } from "@/lib/db";
import { zeroDiffCommand } from "./zero-diff";

zeroDiffCommand(getDb()).then(
  (code) => process.exit(code),
  (e: unknown) => {
    // The error's name alone: a driver message can quote a statement.
    console.error(`access zero-diff: failed (${e instanceof Error ? e.name : "unknown"})`);
    process.exit(2);
  }
);
