/**
 * `node dist/access-zero-diff.js`: today's access decisions against the
 * rules of the code before the access view, for every user in the database
 * (`zero-diff.ts`). Read only; prints counts only; exits 0 when no user
 * differs unexpectedly, 1 when one does, and 2 when the run itself fails or
 * cannot be trusted (it checks every user it finds, and says INCOMPLETE when
 * one appeared that it did not check). Takes no arguments. Its last line is
 * the verdict, and the only line the deploy relays to a public log.
 *
 * Nothing it prints can carry the database credential. The URL is checked
 * before anything else runs, and refused with a fixed line when unset, empty
 * or not a URL. Everything after that, the client's construction included
 * (the driver parses the URL when the client is built, and the error it
 * throws quotes the input), runs inside one guard, and the process-level
 * handlers catch whatever escapes it. Every failure prints one fixed line
 * naming only the error's class: never its message, input, cause or stack.
 *
 * Its own entry, like `dist/tokens.js`, so it runs whenever it is started
 * and never on an import. The modules that build a client are imported only
 * inside the guard.
 */
import { writeSync } from "node:fs";
import { envValue } from "@datatorag-mcp/config";
import { errorClass } from "./error-class";

/** Writes one line to a stream synchronously, so an exit cannot cut it. */
const write = (fd: 1 | 2, line: string) => writeSync(fd, `${line}\n`);

function stop(line: string): never {
  write(2, line);
  process.exit(2);
}

const failed = (e: unknown) => stop(`access zero-diff: failed (${errorClass(e)})`);
process.on("uncaughtException", failed);
process.on("unhandledRejection", failed);

async function main(): Promise<number> {
  let url = "";
  try {
    // No fallback: an unset URL is refused, never filled in from PG*
    // variables or a local default. The schema's check for this one key, so
    // a value that is no URL never reaches the driver, and nothing else in
    // the configuration is read: the command is given DATABASE_URL, and the
    // gws_run allowlist (GWS_RUN_ALLOWED_ACCOUNTS) when the gateway has one,
    // which both sides read at call time.
    url = envValue("DATABASE_URL");
    if (url.trim() === "") throw new Error("empty");
  } catch {
    stop("access zero-diff: DATABASE_URL is not set to a URL");
  }
  const { createDb } = await import("@datatorag-mcp/db");
  const { zeroDiffCommand } = await import("./zero-diff");
  const db = createDb(url);
  return zeroDiffCommand(db, process.argv.slice(2), {
    log: (line) => write(1, line),
    error: (line) => write(2, line),
  });
}

main().then((code) => process.exit(code), failed);
