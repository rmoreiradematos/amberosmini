-- destructive: remove obsolete Chief of Staff assistant schema after challenge scope reduction; no sourcing business data affected
DROP TABLE IF EXISTS "assistant"."files" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "assistant"."messages" CASCADE;--> statement-breakpoint
DROP TABLE IF EXISTS "assistant"."threads" CASCADE;--> statement-breakpoint
DROP SCHEMA IF EXISTS "assistant";
