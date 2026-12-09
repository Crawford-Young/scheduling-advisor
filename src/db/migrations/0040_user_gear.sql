CREATE TABLE "user_gear" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"activity_group" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_gear_user_name_key_unique" UNIQUE("user_id","name_key"),
	CONSTRAINT "user_gear_activity_group_valid" CHECK ("user_gear"."activity_group" IN ('workout','stretch','read','code','other')),
	CONSTRAINT "user_gear_name_length" CHECK (char_length("user_gear"."name") BETWEEN 1 AND 40),
	CONSTRAINT "user_gear_name_key_length" CHECK (char_length("user_gear"."name_key") BETWEEN 1 AND 40)
);
--> statement-breakpoint
ALTER TABLE "user_gear" ADD CONSTRAINT "user_gear_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;