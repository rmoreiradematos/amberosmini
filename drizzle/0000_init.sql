CREATE SCHEMA "catalog";
--> statement-breakpoint
CREATE SCHEMA "suppliers";
--> statement-breakpoint
CREATE SCHEMA "assistant";
--> statement-breakpoint
CREATE TABLE "catalog"."products" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"brand" text NOT NULL,
	"sku" text NOT NULL,
	"name" text,
	"color" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "suppliers"."suppliers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"role" text NOT NULL,
	"quality" real NOT NULL,
	"price_tier" text NOT NULL,
	"lead_time_days" integer NOT NULL,
	"payment_terms" text NOT NULL,
	"instalments" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant"."files" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant"."messages" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_id" text NOT NULL,
	"seq" integer NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"calls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tables" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant"."threads" (
	"id" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "products_brand_sku" ON "catalog"."products" USING btree ("brand","sku");--> statement-breakpoint
CREATE INDEX "messages_thread_idx" ON "assistant"."messages" USING btree ("thread_id","seq");