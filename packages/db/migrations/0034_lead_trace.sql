CREATE TABLE "lead_trace" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"day" text NOT NULL,
	"account_id" uuid NOT NULL,
	"opportunity" text NOT NULL,
	"event_url" text,
	"stage" text NOT NULL,
	"reason" text NOT NULL,
	"score" real,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lead_trace" ADD CONSTRAINT "lead_trace_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_trace_day_idx" ON "lead_trace" USING btree ("day");--> statement-breakpoint
CREATE INDEX "lead_trace_account_idx" ON "lead_trace" USING btree ("account_id");