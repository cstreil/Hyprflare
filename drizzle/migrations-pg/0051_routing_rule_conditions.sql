-- Better inbox rules: multiple conditions and action options. See implementations/RULES.md and the SQLite twin 0127.
ALTER TABLE "routing_rules" ADD COLUMN "conditions" text;
--> statement-breakpoint
ALTER TABLE "routing_rules" ADD COLUMN "options" text;
