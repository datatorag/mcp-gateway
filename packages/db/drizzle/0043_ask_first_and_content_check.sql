-- Run this through the migrator, which puts every statement of a run in one
-- transaction, or by hand inside BEGIN and COMMIT: SET LOCAL does nothing
-- outside a transaction. A timeout rolls back every statement, and the
-- migration is run again.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
SET LOCAL idle_in_transaction_session_timeout = '10s';--> statement-breakpoint
-- Each default is a constant, so no row is rewritten. It needs users to
-- itself for a moment, and every tool call uses users. While it waits, for
-- three seconds at most, the queries that come after it wait too.
ALTER TABLE "users" ADD COLUMN "ask_first" text DEFAULT 'off' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "content_check" text DEFAULT 'off' NOT NULL;