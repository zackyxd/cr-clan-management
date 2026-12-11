/**
 * One /stats run per guild at a time.
 *
 * The sheet-writing autofill jobs (cur-clan, kicks tags) also check it and back off while a /stats run is
 * writing to the same spreadsheet, since concurrent writes make transient Google Sheets 503s more likely.
 */

const runningGuilds = new Set<string>();

export function isStatsRunActive(guildId: string): boolean {
  return runningGuilds.has(guildId);
}

/** Claim the guild's stats run. False if one is already running. */
export function tryStartStatsRun(guildId: string): boolean {
  if (runningGuilds.has(guildId)) return false;
  runningGuilds.add(guildId);
  return true;
}

export function finishStatsRun(guildId: string): void {
  runningGuilds.delete(guildId);
}
