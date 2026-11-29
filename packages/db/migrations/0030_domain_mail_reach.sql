ALTER TABLE "domain_mail" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "domain_mail" ADD COLUMN "phone_source" text;--> statement-breakpoint
ALTER TABLE "domain_mail" ADD COLUMN "reach_checked_at" timestamp with time zone;