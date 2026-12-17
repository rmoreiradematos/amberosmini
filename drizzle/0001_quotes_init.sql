CREATE SCHEMA "quotes";
--> statement-breakpoint
CREATE TABLE "quotes"."quotation_issues" (
	"id" text PRIMARY KEY NOT NULL,
	"quotation_id" text NOT NULL,
	"seq" integer NOT NULL,
	"kind" text NOT NULL,
	"message" text NOT NULL,
	"sheet" text,
	"cell" text,
	"field" text
);
--> statement-breakpoint
CREATE TABLE "quotes"."quotation_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"quotation_id" text NOT NULL,
	"seq" integer NOT NULL,
	"raw_sku" text NOT NULL,
	"description" text,
	"match_status" text NOT NULL,
	"matched_sku" text,
	"match_reason" text NOT NULL,
	"match_candidates" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quotes"."quotation_tiers" (
	"id" text PRIMARY KEY NOT NULL,
	"line_id" text NOT NULL,
	"min_qty" real NOT NULL,
	"unit_price" real NOT NULL,
	"discount_pct" real
);
--> statement-breakpoint
CREATE TABLE "quotes"."quotations" (
	"id" text PRIMARY KEY NOT NULL,
	"file_name" text NOT NULL,
	"supplier" text,
	"currency" text NOT NULL,
	"terms" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
