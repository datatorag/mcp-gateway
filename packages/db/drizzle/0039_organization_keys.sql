-- Run this through the migrator, which puts every statement of a run in one
-- transaction, or by hand inside BEGIN and COMMIT: SET LOCAL does nothing
-- outside a transaction. Each ALTER below needs its table's exclusive lock
-- and holds it until the commit. None waits more than three seconds for it,
-- so queries queued behind a waiting ALTER are released quickly; a timeout
-- rolls back every statement, and the migration is run again.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
-- A connection that stalls between statements is ended after ten seconds, and its transaction rolled back, so it cannot go on holding the locks.
SET LOCAL idle_in_transaction_session_timeout = '10s';--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_slug_shape" CHECK ("organizations"."slug" ~ '^[256789bcdfghjkmnpqrstvwxz]{12}$');--> statement-breakpoint
-- On each table the new unique key is added before the old one is dropped.
-- connected_accounts comes last because every tool call reads it.
ALTER TABLE "oauth_consents" ADD CONSTRAINT "oauth_consents_space_client_unique" UNIQUE NULLS NOT DISTINCT("user_id","organization_id","client_id");--> statement-breakpoint
ALTER TABLE "oauth_consents" DROP CONSTRAINT "oauth_consents_user_client_unique";--> statement-breakpoint
ALTER TABLE "connected_accounts" ADD CONSTRAINT "connected_accounts_space_account_unique" UNIQUE NULLS NOT DISTINCT("user_id","organization_id","connector_type","account_email","external_account_id");--> statement-breakpoint
ALTER TABLE "connected_accounts" DROP CONSTRAINT "uq_user_connector_email_external";--> statement-breakpoint
-- At most one default account per login, space, and service. NULLS NOT
-- DISTINCT makes a login's personal rows, whose organization_id is null,
-- one group per service. Same table and same lock as the two statements
-- before it. It fails, and every statement above is rolled back, if any
-- login already has two default accounts for one service.
CREATE UNIQUE INDEX "connected_accounts_one_default_uq" ON "connected_accounts" USING btree ("user_id","organization_id","connector_type") NULLS NOT DISTINCT WHERE "connected_accounts"."is_default";
