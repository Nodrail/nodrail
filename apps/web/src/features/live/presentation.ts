import type { Tone } from "@/components/app/tones";
import type { RunActivityDto } from "@/contracts/v1/coordination";
import { timeAgo } from "@/lib/time";

/** How a live run's activity reads: working, or idle with no tool calls. */
export function activityLooks(activity: RunActivityDto): {
  tone: Tone;
  label: string;
} {
  return activity.idle
    ? { tone: "neutral", label: "Idle" }
    : { tone: "success", label: "Active" };
}

/** Sessions and the last tool call, in words. */
export function activityText(activity: RunActivityDto, now = Date.now()) {
  const sessions = `${activity.sessions} session${activity.sessions === 1 ? "" : "s"}`;
  const call = activity.lastCallAt
    ? `last tool call ${timeAgo(activity.lastCallAt, now)}`
    : "no tool call yet";
  return `${sessions} · ${call}`;
}

/** A run key or, before a connected run has one, its digest, shortened. */
export const runLabel = (run: string) =>
  /^[0-9a-f]{32}$/.test(run) ? `run ${run.slice(0, 12)}` : run;
