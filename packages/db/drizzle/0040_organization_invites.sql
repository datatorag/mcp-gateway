-- Run this through the migrator, which puts every statement of a run in one
-- transaction, or by hand inside BEGIN and COMMIT: SET LOCAL does nothing
-- outside a transaction. A timeout rolls back every statement, and the
-- migration is run again.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
SET LOCAL idle_in_transaction_session_timeout = '10s';--> statement-breakpoint
CREATE TABLE "organization_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"token_hash" text NOT NULL,
	"invited_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"accepted_by" uuid,
	"cancelled_at" timestamp with time zone,
	"cancelled_by" uuid,
	CONSTRAINT "organization_invites_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "organization_invites_email_lowercase" CHECK ("organization_invites"."email" = lower("organization_invites"."email")),
	CONSTRAINT "organization_invites_token_hash_shape" CHECK ("organization_invites"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "organization_invites_expires_after_created" CHECK ("organization_invites"."expires_at" > "organization_invites"."created_at"),
	CONSTRAINT "organization_invites_one_ending" CHECK ("organization_invites"."accepted_at" is null or "organization_invites"."cancelled_at" is null)
);--> statement-breakpoint
CREATE UNIQUE INDEX "organization_invites_one_open_uq" ON "organization_invites" USING btree ("organization_id","email") WHERE "organization_invites"."accepted_at" is null and "organization_invites"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "organization_invites_organization_created_idx" ON "organization_invites" USING btree ("organization_id","created_at");--> statement-breakpoint
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Each of the three below blocks writes to users until the commit, and every
-- tool call writes to users, so they come last.
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_accepted_by_users_id_fk" FOREIGN KEY ("accepted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_cancelled_by_users_id_fk" FOREIGN KEY ("cancelled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
