import { NudgeSchedule, type NudgeSettings } from '../../../src/features/race-tracking/nudgeSchedule.js';

const at = (iso: string) => new Date(iso);

function interval(startHour: number, startMinute: number, intervalHours: number | null): NudgeSettings {
  return {
    nudge_method: 'interval',
    race_nudge_start_hour: startHour,
    race_nudge_start_minute: startMinute,
    race_nudge_interval_hours: intervalHours,
    race_nudge_hours_before_array: null,
  };
}

function hoursBefore(hours: number[] | null): NudgeSettings {
  return {
    nudge_method: 'hours_before_end',
    race_nudge_start_hour: null,
    race_nudge_start_minute: null,
    race_nudge_interval_hours: null,
    race_nudge_hours_before_array: hours,
  };
}

function build(settings: NudgeSettings): NudgeSchedule {
  const schedule = NudgeSchedule.fromClanSettings(settings);
  if (!schedule) throw new Error('expected a schedule');
  return schedule;
}

const hhmm = (s: NudgeSchedule) =>
  s.times.map((t) => `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`);

describe('NudgeSchedule.fromClanSettings', () => {
  it.each([
    ['disabled', { ...interval(10, 0, 3), nudge_method: 'disabled' }],
    ['unknown method', { ...interval(10, 0, 3), nudge_method: 'weekly' }],
    ['interval without start hour', { ...interval(10, 0, 3), race_nudge_start_hour: null }],
    ['interval without start minute', { ...interval(10, 0, 3), race_nudge_start_minute: null }],
    ['interval without interval', interval(10, 0, null)],
    ['interval of 0 hours', interval(10, 0, 0)],
    ['hours_before_end without hours', hoursBefore(null)],
    ['hours_before_end with empty hours', hoursBefore([])],
  ])('returns null for %s', (_label, settings) => {
    expect(NudgeSchedule.fromClanSettings(settings as NudgeSettings)).toBeNull();
  });

  // Regression: the old while(true) loop never terminated for this combo and OOM'd the bot.
  it('builds 10:00 every 3h up to the war-day boundary', () => {
    expect(hhmm(build(interval(10, 0, 3)))).toEqual([
      '10:00', '13:00', '16:00', '19:00', '22:00', '01:00', '04:00', '07:00',
    ]);
  });

  it('terminates with a bounded schedule for every start hour and interval', () => {
    for (let start = 0; start < 24; start++) {
      for (let every = 1; every <= 24; every++) {
        const s = build(interval(start, 0, every));
        expect(s.total).toBeGreaterThan(0);
        expect(s.total).toBeLessThanOrEqual(25);
      }
    }
  });

  it('wraps an interval schedule past midnight and ends on the boundary', () => {
    expect(hhmm(build(interval(21, 0, 4)))).toEqual(['21:00', '01:00', '05:00', '09:00']);
  });

  it('includes 09:00 at both ends when an interval starts on the boundary', () => {
    const s = build(interval(9, 0, 3));
    expect(hhmm(s)).toEqual(['09:00', '12:00', '15:00', '18:00', '21:00', '00:00', '03:00', '06:00', '09:00']);
  });

  it('orders hours_before_end largest first, whatever the input order', () => {
    const s = build(hoursBefore([2, 18, 6]));
    expect(hhmm(s)).toEqual(['15:00', '03:00', '07:00']);
    expect(s.times.map((t) => t.hoursBefore)).toEqual([18, 6, 2]);
  });

  it('handles fractional hours_before_end', () => {
    expect(hhmm(build(hoursBefore([1.5])))).toEqual(['07:30']);
  });

  it('does not mutate the settings array', () => {
    const hours = [2, 18, 6];
    build(hoursBefore(hours));
    expect(hours).toEqual([2, 18, 6]);
  });
});

describe('NudgeSchedule.indexAt', () => {
  const s = build(interval(21, 0, 4)); // 21:00, 01:00, 05:00, 09:00

  it.each([
    ['before the first nudge, still counts as 1', '2026-12-10T12:00:00Z', 1],
    ['on the first nudge', '2026-12-10T21:00:00Z', 1],
    ['after midnight, past the second', '2026-12-11T02:00:00Z', 2],
    ['just before the war-day boundary', '2026-12-11T08:59:00Z', 3],
  ])('%s', (_label, now, expected) => {
    expect(s.indexAt(at(now))).toBe(expected);
  });
});

describe('NudgeSchedule.matches', () => {
  const s = build(interval(21, 0, 4));

  it('returns the 1-based index of the nudge due this minute', () => {
    expect(s.matches(at('2026-12-11T01:00:00Z'))).toBe(2);
    expect(s.matches(at('2026-12-11T01:00:59Z'))).toBe(2);
  });

  it('returns null between nudges', () => {
    expect(s.matches(at('2026-12-11T01:01:00Z'))).toBeNull();
  });

  it('matches the first 09:00 when the boundary appears twice', () => {
    expect(build(interval(9, 0, 3)).matches(at('2026-12-10T09:00:00Z'))).toBe(1);
  });
});

describe('NudgeSchedule.isFullPing', () => {
  it('treats a single-nudge schedule as a full ping', () => {
    expect(build(hoursBefore([2])).isFullPing(1)).toBe(true);
  });

  it.each([
    [4, [false, false, true, true]],
    [5, [false, false, false, true, true]],
  ])('splits %i nudges at the half-way point', (total, expected) => {
    const s = build(hoursBefore([5, 4, 3, 2, 1].slice(0, total)));
    expect(expected.map((_, i) => s.isFullPing(i + 1))).toEqual(expected);
  });
});

describe('NudgeSchedule.nextFullPing', () => {
  const s = build(interval(21, 0, 4)); // full pings are 3 (05:00) and 4 (09:00, the boundary)

  it('returns the next full-ping nudge still to fire', () => {
    expect(s.nextFullPing(at('2026-12-11T02:00:00Z'))).toBe(3);
  });

  it('returns null once the last full ping of the war day has passed', () => {
    expect(s.nextFullPing(at('2026-12-11T06:00:00Z'))).toBeNull();
  });
});

describe('NudgeSchedule.occurrenceOf', () => {
  const s = build(interval(21, 0, 4));

  it('places a nudge after midnight on the next calendar day', () => {
    expect(s.occurrenceOf(2, at('2026-12-10T22:00:00Z'))).toEqual(at('2026-12-11T01:00:00Z'));
  });

  it('stays in the current war day when asked after midnight', () => {
    expect(s.occurrenceOf(1, at('2026-12-11T02:00:00Z'))).toEqual(at('2026-12-10T21:00:00Z'));
    expect(s.occurrenceOf(3, at('2026-12-11T02:00:00Z'))).toEqual(at('2026-12-11T05:00:00Z'));
  });

  it('throws for a nudge outside the schedule', () => {
    expect(() => s.occurrenceOf(5, at('2026-12-11T02:00:00Z'))).toThrow(RangeError);
  });
});
