-- Run this through the migrator, which puts every statement of a run in one
-- transaction, or by hand inside BEGIN and COMMIT: SET LOCAL does nothing
-- outside a transaction. A timeout rolls back every statement, and the
-- migration is run again.
SET LOCAL lock_timeout = '3s';--> statement-breakpoint
SET LOCAL statement_timeout = '30s';--> statement-breakpoint
SET LOCAL idle_in_transaction_session_timeout = '10s';--> statement-breakpoint
CREATE TABLE "organization_billing" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"stripe_subscription_id" text,
	"stripe_price_id" text,
	"status" text,
	"seats" integer DEFAULT 0 NOT NULL,
	"current_period_start" timestamp with time zone,
	"current_period_end" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_billing_stripe_customer_id_unique" UNIQUE("stripe_customer_id"),
	CONSTRAINT "organization_billing_stripe_subscription_id_unique" UNIQUE("stripe_subscription_id"),
	CONSTRAINT "organization_billing_seats_not_negative" CHECK ("organization_billing"."seats" >= 0),
	CONSTRAINT "organization_billing_seats_need_subscription" CHECK ("organization_billing"."seats" = 0 or ("organization_billing"."stripe_subscription_id" is not null and "organization_billing"."status" is not null))
);--> statement-breakpoint
ALTER TABLE "organization_billing" ADD CONSTRAINT "organization_billing_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;