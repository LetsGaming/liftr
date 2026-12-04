PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_bodyweight_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`date` text NOT NULL,
	`weight_kg` real NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_bodyweight_logs`("id", "user_id", "date", "weight_kg") SELECT "id", "user_id", "date", "weight_kg" FROM `bodyweight_logs`;--> statement-breakpoint
DROP TABLE `bodyweight_logs`;--> statement-breakpoint
ALTER TABLE `__new_bodyweight_logs` RENAME TO `bodyweight_logs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE TABLE `__new_planned_routes` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`order_index` integer DEFAULT 0 NOT NULL,
	`waypoints_json` text NOT NULL,
	`distance_m` real NOT NULL,
	`elevation_gain_m` real,
	`geometry_source` text NOT NULL,
	`computed_at` integer NOT NULL,
	`archived_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_planned_routes`("id", "user_id", "name", "order_index", "waypoints_json", "distance_m", "elevation_gain_m", "geometry_source", "computed_at", "archived_at", "created_at") SELECT "id", "user_id", "name", "order_index", "waypoints_json", "distance_m", "elevation_gain_m", "geometry_source", "computed_at", "archived_at", "created_at" FROM `planned_routes`;--> statement-breakpoint
DROP TABLE `planned_routes`;--> statement-breakpoint
ALTER TABLE `__new_planned_routes` RENAME TO `planned_routes`;--> statement-breakpoint
CREATE TABLE `__new_prs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`exercise_id` text NOT NULL,
	`kind` text NOT NULL,
	`value` real NOT NULL,
	`set_id` text,
	`achieved_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`exercise_id`) REFERENCES `exercises`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`set_id`) REFERENCES `sets`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_prs`("id", "user_id", "exercise_id", "kind", "value", "set_id", "achieved_at") SELECT "id", "user_id", "exercise_id", "kind", "value", "set_id", "achieved_at" FROM `prs`;--> statement-breakpoint
DROP TABLE `prs`;--> statement-breakpoint
ALTER TABLE `__new_prs` RENAME TO `prs`;--> statement-breakpoint
CREATE INDEX `prs_exercise_idx` ON `prs` (`exercise_id`);--> statement-breakpoint
CREATE TABLE `__new_rank_events` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`exercise_id` text NOT NULL,
	`tier` text NOT NULL,
	`division` integer NOT NULL,
	`occurred_at` integer NOT NULL,
	`plausibility_reason` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`exercise_id`) REFERENCES `exercises`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_rank_events`("id", "user_id", "exercise_id", "tier", "division", "occurred_at", "plausibility_reason") SELECT "id", "user_id", "exercise_id", "tier", "division", "occurred_at", "plausibility_reason" FROM `rank_events`;--> statement-breakpoint
DROP TABLE `rank_events`;--> statement-breakpoint
ALTER TABLE `__new_rank_events` RENAME TO `rank_events`;--> statement-breakpoint
CREATE INDEX `rank_events_exercise_idx` ON `rank_events` (`exercise_id`);--> statement-breakpoint
CREATE TABLE `__new_ranks` (
	`user_id` text NOT NULL,
	`exercise_id` text NOT NULL,
	`tier` text NOT NULL,
	`division` integer NOT NULL,
	`lp` real NOT NULL,
	`e1rm` real NOT NULL,
	`trust` text NOT NULL,
	`next_target_weight_kg` real,
	`next_target_reps` integer,
	`computed_at` integer NOT NULL,
	`peak_tier` text,
	`peak_division` integer,
	`peak_lp` real,
	`peak_e1rm` real,
	`peak_achieved_at` integer,
	PRIMARY KEY(`user_id`, `exercise_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`exercise_id`) REFERENCES `exercises`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_ranks`("user_id", "exercise_id", "tier", "division", "lp", "e1rm", "trust", "next_target_weight_kg", "next_target_reps", "computed_at", "peak_tier", "peak_division", "peak_lp", "peak_e1rm", "peak_achieved_at") SELECT "user_id", "exercise_id", "tier", "division", "lp", "e1rm", "trust", "next_target_weight_kg", "next_target_reps", "computed_at", "peak_tier", "peak_division", "peak_lp", "peak_e1rm", "peak_achieved_at" FROM `ranks`;--> statement-breakpoint
DROP TABLE `ranks`;--> statement-breakpoint
ALTER TABLE `__new_ranks` RENAME TO `ranks`;--> statement-breakpoint
CREATE TABLE `__new_routines` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`order_index` integer DEFAULT 0 NOT NULL,
	`archived_at` integer,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_routines`("id", "user_id", "name", "order_index", "archived_at", "created_at") SELECT "id", "user_id", "name", "order_index", "archived_at", "created_at" FROM `routines`;--> statement-breakpoint
DROP TABLE `routines`;--> statement-breakpoint
ALTER TABLE `__new_routines` RENAME TO `routines`;--> statement-breakpoint
CREATE TABLE `__new_run_prs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`activity_type` text DEFAULT 'run' NOT NULL,
	`category` text NOT NULL,
	`kind` text NOT NULL,
	`value` real NOT NULL,
	`run_id` text NOT NULL,
	`achieved_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_run_prs`("id", "user_id", "activity_type", "category", "kind", "value", "run_id", "achieved_at") SELECT "id", "user_id", "activity_type", "category", "kind", "value", "run_id", "achieved_at" FROM `run_prs`;--> statement-breakpoint
DROP TABLE `run_prs`;--> statement-breakpoint
ALTER TABLE `__new_run_prs` RENAME TO `run_prs`;--> statement-breakpoint
CREATE INDEX `run_prs_activity_category_idx` ON `run_prs` (`activity_type`,`category`);--> statement-breakpoint
CREATE TABLE `__new_run_rank_events` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`activity_type` text DEFAULT 'run' NOT NULL,
	`category` text NOT NULL,
	`tier` text NOT NULL,
	`division` integer NOT NULL,
	`occurred_at` integer NOT NULL,
	`plausibility_reason` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_run_rank_events`("id", "user_id", "activity_type", "category", "tier", "division", "occurred_at", "plausibility_reason") SELECT "id", "user_id", "activity_type", "category", "tier", "division", "occurred_at", "plausibility_reason" FROM `run_rank_events`;--> statement-breakpoint
DROP TABLE `run_rank_events`;--> statement-breakpoint
ALTER TABLE `__new_run_rank_events` RENAME TO `run_rank_events`;--> statement-breakpoint
CREATE INDEX `run_rank_events_activity_category_idx` ON `run_rank_events` (`activity_type`,`category`);--> statement-breakpoint
CREATE TABLE `__new_run_ranks` (
	`user_id` text NOT NULL,
	`activity_type` text DEFAULT 'run' NOT NULL,
	`category` text NOT NULL,
	`tier` text NOT NULL,
	`division` integer NOT NULL,
	`lp` real NOT NULL,
	`best_speed_mps` real,
	`trust` text,
	`next_target_speed_mps` real,
	`computed_at` integer NOT NULL,
	`peak_tier` text,
	`peak_division` integer,
	`peak_lp` real,
	`peak_speed_mps` real,
	`peak_achieved_at` integer,
	PRIMARY KEY(`user_id`, `activity_type`, `category`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_run_ranks`("user_id", "activity_type", "category", "tier", "division", "lp", "best_speed_mps", "trust", "next_target_speed_mps", "computed_at", "peak_tier", "peak_division", "peak_lp", "peak_speed_mps", "peak_achieved_at") SELECT "user_id", "activity_type", "category", "tier", "division", "lp", "best_speed_mps", "trust", "next_target_speed_mps", "computed_at", "peak_tier", "peak_division", "peak_lp", "peak_speed_mps", "peak_achieved_at" FROM `run_ranks`;--> statement-breakpoint
DROP TABLE `run_ranks`;--> statement-breakpoint
ALTER TABLE `__new_run_ranks` RENAME TO `run_ranks`;--> statement-breakpoint
CREATE TABLE `__new_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`source` text NOT NULL,
	`activity_type` text DEFAULT 'run' NOT NULL,
	`name` text,
	`started_at` integer NOT NULL,
	`distance_m` real NOT NULL,
	`duration_s` real NOT NULL,
	`avg_pace_s_per_km` real,
	`avg_hr` real,
	`elevation_gain_m` real,
	`planned_route_id` text,
	`plausibility_multiplier` real,
	`client_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`planned_route_id`) REFERENCES `planned_routes`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_runs`("id", "user_id", "source", "activity_type", "name", "started_at", "distance_m", "duration_s", "avg_pace_s_per_km", "avg_hr", "elevation_gain_m", "planned_route_id", "plausibility_multiplier", "client_id") SELECT "id", "user_id", "source", "activity_type", "name", "started_at", "distance_m", "duration_s", "avg_pace_s_per_km", "avg_hr", "elevation_gain_m", "planned_route_id", "plausibility_multiplier", "client_id" FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
ALTER TABLE `__new_runs` RENAME TO `runs`;--> statement-breakpoint
CREATE UNIQUE INDEX `runs_user_client_idx` ON `runs` (`user_id`,`client_id`);--> statement-breakpoint
CREATE TABLE `__new_sets` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`workout_exercise_id` text NOT NULL,
	`set_index` integer NOT NULL,
	`weight_kg` real,
	`reps` integer NOT NULL,
	`rpe` real,
	`is_warmup` integer DEFAULT false NOT NULL,
	`kind` text DEFAULT 'normal' NOT NULL,
	`notes` text,
	`logged_at` integer NOT NULL,
	`client_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workout_exercise_id`) REFERENCES `workout_exercises`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_sets`("id", "user_id", "workout_exercise_id", "set_index", "weight_kg", "reps", "rpe", "is_warmup", "kind", "notes", "logged_at", "client_id") SELECT "id", "user_id", "workout_exercise_id", "set_index", "weight_kg", "reps", "rpe", "is_warmup", "kind", "notes", "logged_at", "client_id" FROM `sets`;--> statement-breakpoint
DROP TABLE `sets`;--> statement-breakpoint
ALTER TABLE `__new_sets` RENAME TO `sets`;--> statement-breakpoint
CREATE INDEX `sets_workout_exercise_idx` ON `sets` (`workout_exercise_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `sets_user_client_idx` ON `sets` (`user_id`,`client_id`);--> statement-breakpoint
CREATE TABLE `__new_settings` (
	`user_id` text NOT NULL,
	`key` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`user_id`, `key`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_settings`("user_id", "key", "value") SELECT "user_id", "key", "value" FROM `settings`;--> statement-breakpoint
DROP TABLE `settings`;--> statement-breakpoint
ALTER TABLE `__new_settings` RENAME TO `settings`;--> statement-breakpoint
CREATE TABLE `__new_streaks` (
	`user_id` text NOT NULL,
	`date` text NOT NULL,
	`kind` text NOT NULL,
	`protection_used` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_streaks`("user_id", "date", "kind", "protection_used") SELECT "user_id", "date", "kind", "protection_used" FROM `streaks`;--> statement-breakpoint
DROP TABLE `streaks`;--> statement-breakpoint
ALTER TABLE `__new_streaks` RENAME TO `streaks`;--> statement-breakpoint
CREATE UNIQUE INDEX `streaks_user_date_kind_idx` ON `streaks` (`user_id`,`date`,`kind`);--> statement-breakpoint
CREATE TABLE `__new_workouts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`routine_id` text,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`paused_seconds` integer DEFAULT 0 NOT NULL,
	`plausibility_multiplier` real,
	`consistency_bonus_xp` real,
	`variety_bonus_xp` real,
	`notes` text,
	`client_id` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`routine_id`) REFERENCES `routines`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_workouts`("id", "user_id", "routine_id", "started_at", "ended_at", "paused_seconds", "plausibility_multiplier", "consistency_bonus_xp", "variety_bonus_xp", "notes", "client_id") SELECT "id", "user_id", "routine_id", "started_at", "ended_at", "paused_seconds", "plausibility_multiplier", "consistency_bonus_xp", "variety_bonus_xp", "notes", "client_id" FROM `workouts`;--> statement-breakpoint
DROP TABLE `workouts`;--> statement-breakpoint
ALTER TABLE `__new_workouts` RENAME TO `workouts`;--> statement-breakpoint
CREATE UNIQUE INDEX `workouts_user_client_idx` ON `workouts` (`user_id`,`client_id`);