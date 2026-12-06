CREATE INDEX `bodyweight_logs_user_date_idx` ON `bodyweight_logs` (`user_id`,`date`);--> statement-breakpoint
CREATE INDEX `prs_set_idx` ON `prs` (`set_id`);--> statement-breakpoint
CREATE INDEX `run_prs_run_idx` ON `run_prs` (`run_id`);--> statement-breakpoint
CREATE INDEX `workout_exercises_exercise_idx` ON `workout_exercises` (`exercise_id`);