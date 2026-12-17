CREATE SCHEMA "negotiation";
--> statement-breakpoint
CREATE SCHEMA "purchasing";
--> statement-breakpoint
CREATE TABLE "negotiation"."messages" (
	"id" text PRIMARY KEY NOT NULL,
	"negotiation_id" text NOT NULL,
	"supplier_id" text,
	"speaker" text NOT NULL,
	"body" text NOT NULL,
	"seq" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "negotiation"."offers" (
	"id" text PRIMARY KEY NOT NULL,
	"negotiation_id" text NOT NULL,
	"supplier_id" text NOT NULL,
	"speaker" text NOT NULL,
	"round" integer NOT NULL,
	"offer" jsonb NOT NULL,
	"seq" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "negotiation"."negotiations" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"guidance_note" text DEFAULT '' NOT NULL,
	"baseline" jsonb NOT NULL,
	"quotation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchasing"."convert_idempotency_keys" (
	"key" text PRIMARY KEY NOT NULL,
	"negotiation_id" text NOT NULL,
	"purchase_order_ids" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchasing"."po_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"purchase_order_id" text NOT NULL,
	"supplier_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "purchasing"."purchase_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"negotiation_id" text NOT NULL,
	"supplier_id" text NOT NULL,
	"status" text DEFAULT 'issued' NOT NULL,
	"lead_time_days" integer NOT NULL,
	"payment_terms" text NOT NULL,
	"instalments" jsonb NOT NULL,
	"lines" jsonb NOT NULL,
	"total" real NOT NULL,
	"share_pct" real DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "quotes"."quotation_lines" ADD COLUMN "excluded" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "quotes"."quotations" ADD COLUMN "guidance_note" text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_orders_negotiation_supplier" ON "purchasing"."purchase_orders" USING btree ("negotiation_id","supplier_id");