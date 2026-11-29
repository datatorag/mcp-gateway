CREATE TABLE "scrape_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"tool_name" text NOT NULL,
	"apify_run_id" text,
	"host_hash" text NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"outcome" text,
	"cost_usd" numeric(12, 6)
);
--> statement-breakpoint
ALTER TABLE "scrape_runs" ADD CONSTRAINT "scrape_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scrape_runs_user_started_idx" ON "scrape_runs" USING btree ("user_id","started_at");--> statement-breakpoint
CREATE INDEX "scrape_runs_user_host_started_idx" ON "scrape_runs" USING btree ("user_id","host_hash","started_at");--> statement-breakpoint
CREATE INDEX "scrape_runs_started_idx" ON "scrape_runs" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "scrape_runs_apify_run_uq" ON "scrape_runs" USING btree ("apify_run_id");