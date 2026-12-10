/**
 * Nudge schedule: the ordered nudge times in one war day, built from a clan's
 * nudge method settings. Pure — every time-dependent question takes `now`.
 *
 * Owns the war-day boundary, both nudge methods, midnight wrap-around, and
 * the full-ping rule (the first half of nudges skip attacking-late players).
 * See GLOSSARY.md.
 */

/** War days run from 09:00 UTC to 09:00 UTC. */
export const WAR_DAY_BOUNDARY_UTC_MINUTES = 9 * 60;

const MINUTES_PER_DAY = 24 * 60;

export type NudgeMethod = 'disabled' | 'interval' | 'hours_before_end';

/** The nudge settings columns of a clan (a `clans` row satisfies this). */
export interface NudgeSettings {
  nudge_method: NudgeMethod | string;
  race_nudge_start_hour: number | null;
  race_nudge_start_minute: number | null;
  race_nudge_interval_hours: number | null;
  race_nudge_hours_before_array: number[] | null;
}

export interface NudgeTime {
  hour: number; // 0-23 UTC
  minute: number; // 0-59 UTC
  /** Only set for the hours_before_end method. */
  hoursBefore?: number;
}

/** A position in a schedule: "nudge `number` of `schedule.total`". */
export interface NudgePosition {
  schedule: NudgeSchedule;
  /** 1-based. */
  number: number;
}

interface ScheduledNudge extends NudgeTime {
  /** Minutes after the war-day boundary. May equal MINUTES_PER_DAY (the next boundary). */
  offset: number;
}

function minutesIntoWarDay(now: Date): number {
  return (now.getUTCHours() * 60 + now.getUTCMinutes() - WAR_DAY_BOUNDARY_UTC_MINUTES + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

function warDayStart(now: Date): Date {
  const start = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, WAR_DAY_BOUNDARY_UTC_MINUTES, 0),
  );
  if (start.getTime() > now.getTime()) start.setUTCDate(start.getUTCDate() - 1);
  return start;
}

export class NudgeSchedule {
  private constructor(private readonly nudges: ScheduledNudge[]) {}

  /**
   * Build the schedule for a clan's nudge settings.
   * Returns null when nudges are disabled, the settings are incomplete, or no nudge would fire.
   */
  static fromClanSettings(settings: NudgeSettings): NudgeSchedule | null {
    const nudges =
      settings.nudge_method === 'interval'
        ? intervalNudges(settings)
        : settings.nudge_method === 'hours_before_end'
          ? hoursBeforeEndNudges(settings)
          : [];
    return nudges.length > 0 ? new NudgeSchedule(nudges) : null;
  }

  /** Nudge times in firing order (chronological within the war day). */
  get times(): NudgeTime[] {
    return this.nudges.map(({ hour, minute, hoursBefore }) =>
      hoursBefore === undefined ? { hour, minute } : { hour, minute, hoursBefore },
    );
  }

  get total(): number {
    return this.nudges.length;
  }

  /**
   * 1-based index of the most recent nudge that has fired in the current war day.
   * Before the day's first nudge this is still 1, so an early manual nudge counts as the first.
   */
  indexAt(now: Date): number {
    const nowOffset = minutesIntoWarDay(now);
    let index = 1;
    for (let i = 0; i < this.nudges.length; i++) {
      if (this.nudges[i].offset <= nowOffset) index = i + 1;
      else break;
    }
    return index;
  }

  /** 1-based index of the nudge due in this exact UTC minute, or null. */
  matches(now: Date): number | null {
    const i = this.nudges.findIndex((n) => n.hour === now.getUTCHours() && n.minute === now.getUTCMinutes());
    return i === -1 ? null : i + 1;
  }

  /** Whether nudge n (1-based) pings everyone, including attacking-late players. */
  isFullPing(n: number): boolean {
    return this.total <= 1 || n > Math.ceil(this.total / 2);
  }

  /** 1-based index of the next full-ping nudge still to fire in the current war day, or null. */
  nextFullPing(now: Date): number | null {
    const nowOffset = minutesIntoWarDay(now);
    for (let i = 0; i < this.nudges.length; i++) {
      const { offset } = this.nudges[i];
      if (this.isFullPing(i + 1) && offset > nowOffset && offset < MINUTES_PER_DAY) return i + 1;
    }
    return null;
  }

  /** Calendar time of nudge n (1-based) within the war day containing `now`. */
  occurrenceOf(n: number, now: Date): Date {
    const nudge = this.nudges[n - 1];
    if (!nudge) throw new RangeError(`Nudge ${n} is outside a schedule of ${this.total}`);
    return new Date(warDayStart(now).getTime() + nudge.offset * 60_000);
  }
}

function intervalNudges(s: NudgeSettings): ScheduledNudge[] {
  const { race_nudge_start_hour: startHour, race_nudge_start_minute: startMinute } = s;
  const intervalHours = s.race_nudge_interval_hours;
  if (startHour === null || startMinute === null || intervalHours === null || !(intervalHours > 0)) return [];

  const startTotal = startHour * 60 + startMinute;
  const interval = intervalHours * 60;
  const startOffset = (startTotal - WAR_DAY_BOUNDARY_UTC_MINUTES + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  // Count computed directly: a while-loop waiting to land in the boundary→start gap
  // never terminates for some combos (e.g. 10:00 every 3h) and OOM'd the process.
  const count = Math.floor((MINUTES_PER_DAY - startOffset) / interval) + 1;

  const nudges: ScheduledNudge[] = [];
  for (let i = 0; i < count; i++) {
    const total = startTotal + i * interval;
    nudges.push({ hour: Math.floor(total / 60) % 24, minute: total % 60, offset: startOffset + i * interval });
  }
  return nudges;
}

function hoursBeforeEndNudges(s: NudgeSettings): ScheduledNudge[] {
  const hoursBefore = s.race_nudge_hours_before_array;
  if (!hoursBefore || hoursBefore.length === 0) return [];

  // Largest first, so 18h-before fires before 2h-before regardless of input order.
  return [...hoursBefore]
    .sort((a, b) => b - a)
    .map((h) => {
      const offset = Math.round(MINUTES_PER_DAY - h * 60);
      const clock = (((WAR_DAY_BOUNDARY_UTC_MINUTES + offset) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
      return { hour: Math.floor(clock / 60), minute: clock % 60, hoursBefore: h, offset };
    });
}
