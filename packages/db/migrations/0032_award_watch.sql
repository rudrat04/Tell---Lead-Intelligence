CREATE TABLE "award_watch" (
	"url" text PRIMARY KEY NOT NULL,
	"issuer" text NOT NULL,
	"headline" text NOT NULL,
	"kind" text NOT NULL,
	"region" text,
	"scope" text,
	"quantity" text,
	"bid_due" text,
	"status" text DEFAULT 'watching' NOT NULL,
	"winner" jsonb,
	"checks" integer DEFAULT 0 NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"awarded_at" timestamp with time zone,
	"notified_at" timestamp with time zone
);
