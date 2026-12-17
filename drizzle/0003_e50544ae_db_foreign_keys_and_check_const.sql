DROP INDEX "assistant"."messages_thread_idx";--> statement-breakpoint
ALTER TABLE "assistant"."files" ADD CONSTRAINT "files_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "assistant"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant"."messages" ADD CONSTRAINT "messages_thread_id_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "assistant"."threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes"."quotation_issues" ADD CONSTRAINT "quotation_issues_quotation_id_quotations_id_fk" FOREIGN KEY ("quotation_id") REFERENCES "quotes"."quotations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes"."quotation_lines" ADD CONSTRAINT "quotation_lines_quotation_id_quotations_id_fk" FOREIGN KEY ("quotation_id") REFERENCES "quotes"."quotations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes"."quotation_tiers" ADD CONSTRAINT "quotation_tiers_line_id_quotation_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "quotes"."quotation_lines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiation"."messages" ADD CONSTRAINT "messages_negotiation_id_negotiations_id_fk" FOREIGN KEY ("negotiation_id") REFERENCES "negotiation"."negotiations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "negotiation"."offers" ADD CONSTRAINT "offers_negotiation_id_negotiations_id_fk" FOREIGN KEY ("negotiation_id") REFERENCES "negotiation"."negotiations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchasing"."po_outbox" ADD CONSTRAINT "po_outbox_purchase_order_id_purchase_orders_id_fk" FOREIGN KEY ("purchase_order_id") REFERENCES "purchasing"."purchase_orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "files_thread_idx" ON "assistant"."files" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "quotation_issues_quotation_idx" ON "quotes"."quotation_issues" USING btree ("quotation_id");--> statement-breakpoint
CREATE INDEX "quotation_lines_quotation_idx" ON "quotes"."quotation_lines" USING btree ("quotation_id");--> statement-breakpoint
CREATE INDEX "quotation_tiers_line_idx" ON "quotes"."quotation_tiers" USING btree ("line_id");--> statement-breakpoint
CREATE UNIQUE INDEX "negotiation_messages_negotiation_seq" ON "negotiation"."messages" USING btree ("negotiation_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "negotiation_offers_negotiation_seq" ON "negotiation"."offers" USING btree ("negotiation_id","seq");--> statement-breakpoint
CREATE INDEX "po_outbox_purchase_order_idx" ON "purchasing"."po_outbox" USING btree ("purchase_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_thread_idx" ON "assistant"."messages" USING btree ("thread_id","seq");--> statement-breakpoint
ALTER TABLE "suppliers"."suppliers" ADD CONSTRAINT "suppliers_role" CHECK ("suppliers"."suppliers"."role" in ('quoting', 'simulated'));--> statement-breakpoint
ALTER TABLE "suppliers"."suppliers" ADD CONSTRAINT "suppliers_price_tier" CHECK ("suppliers"."suppliers"."price_tier" in ('cheapest', 'mid', 'premium'));--> statement-breakpoint
ALTER TABLE "suppliers"."suppliers" ADD CONSTRAINT "suppliers_quality_scale" CHECK ("suppliers"."suppliers"."quality" >= 1 and "suppliers"."suppliers"."quality" <= 5);--> statement-breakpoint
ALTER TABLE "suppliers"."suppliers" ADD CONSTRAINT "suppliers_lead_time_positive" CHECK ("suppliers"."suppliers"."lead_time_days" > 0);--> statement-breakpoint
ALTER TABLE "assistant"."files" ADD CONSTRAINT "files_kind" CHECK ("assistant"."files"."kind" in ('csv'));--> statement-breakpoint
ALTER TABLE "assistant"."messages" ADD CONSTRAINT "messages_role" CHECK ("assistant"."messages"."role" in ('user', 'assistant'));--> statement-breakpoint
ALTER TABLE "assistant"."messages" ADD CONSTRAINT "messages_seq_nonneg" CHECK ("assistant"."messages"."seq" >= 0);--> statement-breakpoint
ALTER TABLE "quotes"."quotation_issues" ADD CONSTRAINT "quotation_issues_kind" CHECK ("quotes"."quotation_issues"."kind" in ('model-mapped-column', 'unplaced-column', 'missing-column', 'missing-quantity', 'no-price', 'conflicting-tier', 'currency-assumed', 'no-table', 'swapped-columns'));--> statement-breakpoint
ALTER TABLE "quotes"."quotation_issues" ADD CONSTRAINT "quotation_issues_seq_nonneg" CHECK ("quotes"."quotation_issues"."seq" >= 0);--> statement-breakpoint
ALTER TABLE "quotes"."quotation_lines" ADD CONSTRAINT "quotation_lines_match_status" CHECK ("quotes"."quotation_lines"."match_status" in ('exact', 'corrected', 'ambiguous', 'unmatched'));--> statement-breakpoint
ALTER TABLE "quotes"."quotation_lines" ADD CONSTRAINT "quotation_lines_seq_nonneg" CHECK ("quotes"."quotation_lines"."seq" >= 0);--> statement-breakpoint
ALTER TABLE "quotes"."quotation_tiers" ADD CONSTRAINT "quotation_tiers_min_qty_positive" CHECK ("quotes"."quotation_tiers"."min_qty" > 0);--> statement-breakpoint
ALTER TABLE "quotes"."quotation_tiers" ADD CONSTRAINT "quotation_tiers_unit_price_nonneg" CHECK ("quotes"."quotation_tiers"."unit_price" >= 0);--> statement-breakpoint
ALTER TABLE "quotes"."quotation_tiers" ADD CONSTRAINT "quotation_tiers_discount_pct" CHECK ("quotes"."quotation_tiers"."discount_pct" is null or ("quotes"."quotation_tiers"."discount_pct" >= 0 and "quotes"."quotation_tiers"."discount_pct" <= 100));--> statement-breakpoint
ALTER TABLE "negotiation"."messages" ADD CONSTRAINT "negotiation_messages_speaker" CHECK ("negotiation"."messages"."speaker" in ('brand', 'supplier', 'system'));--> statement-breakpoint
ALTER TABLE "negotiation"."messages" ADD CONSTRAINT "negotiation_messages_seq_nonneg" CHECK ("negotiation"."messages"."seq" >= 0);--> statement-breakpoint
ALTER TABLE "negotiation"."offers" ADD CONSTRAINT "negotiation_offers_speaker" CHECK ("negotiation"."offers"."speaker" in ('brand', 'supplier'));--> statement-breakpoint
ALTER TABLE "negotiation"."offers" ADD CONSTRAINT "negotiation_offers_seq_nonneg" CHECK ("negotiation"."offers"."seq" >= 0);--> statement-breakpoint
ALTER TABLE "negotiation"."negotiations" ADD CONSTRAINT "negotiations_status" CHECK ("negotiation"."negotiations"."status" in ('pending', 'running', 'completed', 'failed', 'converted'));--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ADD CONSTRAINT "purchase_orders_status" CHECK ("purchasing"."purchase_orders"."status" in ('draft', 'issued'));--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ADD CONSTRAINT "purchase_orders_lead_time_positive" CHECK ("purchasing"."purchase_orders"."lead_time_days" > 0);--> statement-breakpoint
ALTER TABLE "purchasing"."purchase_orders" ADD CONSTRAINT "purchase_orders_share_pct" CHECK ("purchasing"."purchase_orders"."share_pct" >= 0 and "purchasing"."purchase_orders"."share_pct" <= 100);