ALTER TABLE "messages" ADD COLUMN "client_message_id" uuid;--> statement-breakpoint
UPDATE "messages" SET "client_message_id" = "id" WHERE "role" = 'user' AND "client_message_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "messages_conversation_client_message_id_idx" ON "messages" USING btree ("conversation_id","client_message_id");