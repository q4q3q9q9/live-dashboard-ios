import { cleanupOldActivities, markOfflineDevices } from "../db";
import { IOS_IDLE_MINUTES } from "./ios";

// Cleanup old activities every hour
setInterval(() => {
  try {
    const result = cleanupOldActivities.run();
    if (result.changes > 0) {
      console.log(`[cleanup] Deleted ${result.changes} old activity records`);
    }
  } catch (e) {
    console.error("[cleanup] Failed:", e);
  }
}, 60 * 60 * 1000);

// Mark offline devices every 60 seconds
setInterval(() => {
  try {
    markOfflineDevices.run(IOS_IDLE_MINUTES);
  } catch {
    // silent
  }
}, 60_000);

console.log(
  `[cleanup] Scheduled: hourly data cleanup + 60s offline check (iOS idle ${IOS_IDLE_MINUTES} min)`
);
