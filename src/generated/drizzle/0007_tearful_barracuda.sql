CREATE TABLE "generation_charge" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"generation_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"code_hash" text NOT NULL,
	"charge_ids" text[] NOT NULL,
	"real_cents" integer DEFAULT 0 NOT NULL,
	"released_at" timestamp(6) with time zone,
	"created_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "workspace_refund_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" text NOT NULL,
	"day" text NOT NULL,
	"refunded_cents" integer DEFAULT 0 NOT NULL,
	"refunded_turns" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now(),
	CONSTRAINT "workspace_refund_usage_workspaceId_day_unique" UNIQUE("workspace_id","day")
);
--> statement-breakpoint
CREATE INDEX "generation_charge_generation_id_workspace_id_index" ON "generation_charge" USING btree ("generation_id","workspace_id");--> statement-breakpoint
CREATE INDEX "generation_charge_created_at_index" ON "generation_charge" USING btree ("created_at");