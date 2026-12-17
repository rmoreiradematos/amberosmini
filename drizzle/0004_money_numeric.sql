-- destructive: real → numeric for money, values are preserved by the cast
ALTER TABLE "quotes"."quotation_tiers" ALTER COLUMN "min_qty" SET DATA TYPE integer;--> statement-breakpoint
ALTER TABLE "quotes"."quotation_tiers" ALTER COLUMN "unit_price" SET DATA TYPE numeric(14, 4);--> statement-breakpoint
ALTER TABLE "quotes"."quotation_tiers" ALTER COLUMN "discount_pct" SET DATA TYPE numeric(5, 2);--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ALTER COLUMN "total" SET DATA TYPE numeric(14, 2);--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ALTER COLUMN "share_pct" SET DATA TYPE numeric(5, 2);--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ALTER COLUMN "share_pct" SET DEFAULT 100;