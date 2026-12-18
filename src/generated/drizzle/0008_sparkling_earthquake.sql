DROP TABLE "generation_sample" CASCADE;--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "ai_training_consent";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "ai_training_consent_at";--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN "ai_training_consent_version";