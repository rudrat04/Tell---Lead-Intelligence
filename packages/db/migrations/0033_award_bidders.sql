ALTER TABLE "award_watch" ADD COLUMN "bidders" jsonb;--> statement-breakpoint
ALTER TABLE "award_watch" ADD COLUMN "bidder_checks" integer DEFAULT 0 NOT NULL;