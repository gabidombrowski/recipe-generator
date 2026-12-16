import cron, { type ScheduledTask } from "node-cron";
import { getSettings, listUserIds } from "~/server/db/state";
import { allowedGitHubIds, type UserId } from "~/server/identity";
import { loggerFor } from "~/server/logger";
import { weeklyCronExpression } from "~/lib/days";
import { runWeeklyGeneration } from "./run";

/**
 * Cron registration: one weekly task per user, on that user's own day, time
 * and timezone.
 *
 * Registered from `instrumentation.ts` and refreshed whenever someone changes
 * their schedule. The tasks live on `globalThis` because Next's dev server
 * re-imports modules on edit and would otherwise stack a new schedule on every
 * save until the same week was being planned a dozen times.
 */

const log = loggerFor("cron");

interface UserTask {
  task: ScheduledTask;
  /** Expression and timezone together: either changing means re-registering. */
  key: string;
}

const globalForCron = globalThis as unknown as {
  __schedulerTasks?: Map<UserId, UserTask>;
};

function tasks(): Map<UserId, UserTask> {
  globalForCron.__schedulerTasks ??= new Map();
  return globalForCron.__schedulerTasks;
}

function unregister(userId: UserId): void {
  const existing = tasks().get(userId);
  if (!existing) return;
  void existing.task.destroy();
  tasks().delete(userId);
}

/** Registers, re-registers or removes one user's weekly task. */
function registerFor(userId: UserId): void {
  // Someone taken off the allowlist keeps their rows but loses their weekly
  // run: it would otherwise go on planning for them, and on the owner's key.
  if (!allowedGitHubIds().includes(userId)) {
    unregister(userId);
    return;
  }

  const settings = getSettings(userId);

  // Nobody is planned for before they have finished setup: the defaults the
  // wizard has not replaced yet are not anyone's real week.
  if (!settings.setupComplete) {
    unregister(userId);
    return;
  }

  const expression = weeklyCronExpression(settings.generationDay, settings.generationTime);
  const key = `${expression}|${settings.timezone}`;
  if (tasks().get(userId)?.key === key) return;
  unregister(userId);

  if (!cron.validate(expression)) {
    log.error({ userId, expression }, "invalid cron expression; scheduler not registered");
    return;
  }

  const task = cron.schedule(
    expression,
    () => {
      // Read at fire time, not registration time: the switch can be flipped,
      // or setup reopened, without moving the schedule.
      if (!allowedGitHubIds().includes(userId)) {
        log.info({ userId, expression }, "scheduler fired; user is no longer allowed, skipping");
        return;
      }
      const current = getSettings(userId);
      if (!current.setupComplete) {
        log.info({ userId, expression }, "scheduler fired; setup is not complete, skipping");
        return;
      }
      if (!current.scheduledRunsEnabled) {
        log.info({ userId, expression }, "scheduler fired; scheduled runs are off, skipping");
        return;
      }
      log.info({ userId, expression, timezone: settings.timezone }, "scheduler fired");
      void runWeeklyGeneration({ userId, trigger: "cron" }).catch((error: unknown) => {
        log.error({ err: error, userId }, "unhandled error in scheduled run");
      });
    },
    { timezone: settings.timezone },
  );
  tasks().set(userId, { task, key });

  log.info(
    {
      userId,
      expression,
      timezone: settings.timezone,
      generationDay: settings.generationDay,
      generationTime: settings.generationTime,
    },
    "weekly scheduler registered",
  );
}

/**
 * Brings every user's task in line with their current settings. Only users
 * still on the allowlist get one: settings rows outlive a revoked invite.
 */
export function registerScheduler(): void {
  const allowed = new Set(allowedGitHubIds());
  const users = new Set(listUserIds().filter((id) => allowed.has(id)));
  for (const userId of tasks().keys()) {
    if (!users.has(userId)) unregister(userId);
  }
  for (const userId of users) registerFor(userId);
}

/** Call after a user's schedule, timezone or setup state changes. */
export function refreshScheduler(userId: UserId): void {
  registerFor(userId);
}
