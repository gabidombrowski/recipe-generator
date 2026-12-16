-- Per-user data. Hand-edited after `drizzle-kit generate`: SQLite cannot add a
-- NOT NULL column without a default to a table that already has rows, so each
-- ADD gets DEFAULT ''. No signed-in user has the id '', so existing rows are
-- invisible until `claimLegacyRows` (src/server/db/owner.ts) assigns them to
-- OWNER_GITHUB_ID at boot. The Drizzle schema deliberately has no default, so
-- new inserts must name their owner.
CREATE TABLE `context_notes` (
	`user_id` text PRIMARY KEY NOT NULL,
	`body` text DEFAULT '' NOT NULL,
	`updated_at` text DEFAULT (current_timestamp) NOT NULL
);
--> statement-breakpoint
DROP INDEX `excluded_ingredients_name_unique`;--> statement-breakpoint
ALTER TABLE `excluded_ingredients` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `excluded_ingredients_user_name_unique` ON `excluded_ingredients` (`user_id`,`name_lower`);--> statement-breakpoint
DROP INDEX `grocery_checks_week_line_unique`;--> statement-breakpoint
ALTER TABLE `grocery_checks` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `grocery_checks_user_week_line_unique` ON `grocery_checks` (`user_id`,`week_start`,`line_key`);--> statement-breakpoint
DROP INDEX `ingredient_tags_name_unique`;--> statement-breakpoint
ALTER TABLE `ingredient_tags` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `ingredient_tags_user_name_unique` ON `ingredient_tags` (`user_id`,`name`);--> statement-breakpoint
DROP INDEX `pantry_staples_name_unique`;--> statement-breakpoint
ALTER TABLE `pantry_staples` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `pantry_staples_user_name_unique` ON `pantry_staples` (`user_id`,`name`);--> statement-breakpoint
DROP INDEX `plan_slots_date_meal_unique`;--> statement-breakpoint
ALTER TABLE `plan_slots` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `plan_slots_user_date_meal_unique` ON `plan_slots` (`user_id`,`date`,`meal`);--> statement-breakpoint
DROP INDEX `recipes_name_unique`;--> statement-breakpoint
ALTER TABLE `recipes` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `recipes_user_name_unique` ON `recipes` (`user_id`,`name`);--> statement-breakpoint
ALTER TABLE `constraints` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `constraints_user_idx` ON `constraints` (`user_id`);--> statement-breakpoint
ALTER TABLE `context_chunks` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `context_chunks_user_idx` ON `context_chunks` (`user_id`);--> statement-breakpoint
ALTER TABLE `generation_feedback` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `generation_feedback_user_idx` ON `generation_feedback` (`user_id`);--> statement-breakpoint
ALTER TABLE `leftover_items` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `leftover_items_user_idx` ON `leftover_items` (`user_id`);--> statement-breakpoint
ALTER TABLE `profile` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `profile_user_unique` ON `profile` (`user_id`);--> statement-breakpoint
ALTER TABLE `scheduler_runs` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `scheduler_runs_user_idx` ON `scheduler_runs` (`user_id`);--> statement-breakpoint
ALTER TABLE `settings` ADD `user_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `settings_user_unique` ON `settings` (`user_id`);