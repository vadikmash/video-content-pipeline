CREATE TABLE "provider_costs" (
	"id" serial PRIMARY KEY NOT NULL,
	"project_id" text,
	"stage" text NOT NULL,
	"port" text NOT NULL,
	"provider" text NOT NULL,
	"model" text,
	"request_id" text,
	"units" jsonb NOT NULL,
	"unit_prices" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"price_version" text NOT NULL,
	"cost_usd" double precision,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_costs" ADD CONSTRAINT "provider_costs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "provider_costs_project_idx" ON "provider_costs" USING btree ("project_id");