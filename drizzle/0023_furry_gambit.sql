ALTER TYPE "public"."team_side" ADD VALUE 'c';--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "team_c_name" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "team_count" integer DEFAULT 2 NOT NULL;