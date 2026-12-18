CREATE TABLE "purchasing"."po_processed_events" (
	"event_key" text PRIMARY KEY NOT NULL,
	"purchase_order_id" text NOT NULL,
	"supplier_id" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "quotes"."quotation_issues" DROP CONSTRAINT "quotation_issues_kind";--> statement-breakpoint
ALTER TABLE "quotes"."quotation_tiers" ADD COLUMN "discount_included" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "negotiation"."negotiations" ADD COLUMN "currency" text DEFAULT 'USD' NOT NULL;--> statement-breakpoint
ALTER TABLE "negotiation"."negotiations" ADD COLUMN "supplier_capacities" jsonb DEFAULT '{"sup_1":100,"sup_2":100,"sup_3":100}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "negotiation"."negotiations" ADD COLUMN "final_recommendation" jsonb;--> statement-breakpoint
ALTER TABLE "negotiation"."negotiations" ADD COLUMN "recommendation_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ADD COLUMN "currency" text DEFAULT 'USD' NOT NULL;--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ADD COLUMN "recommendation_id" text;--> statement-breakpoint
ALTER TABLE "purchasing"."po_processed_events" ADD CONSTRAINT "po_processed_events_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "purchasing"."purchase_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "po_processed_events_po_idx" ON "purchasing"."po_processed_events" USING btree ("purchase_order_id");--> statement-breakpoint
ALTER TABLE "quotes"."quotation_issues" ADD CONSTRAINT "quotation_issues_kind" CHECK ("quotes"."quotation_issues"."kind" in ('model-mapped-column', 'unplaced-column', 'missing-column', 'missing-quantity', 'no-price', 'conflicting-tier', 'currency-assumed', 'no-table', 'swapped-columns', 'total-mismatch', 'formula-no-cached-result', 'discount-already-included', 'multi-table-sheet'));