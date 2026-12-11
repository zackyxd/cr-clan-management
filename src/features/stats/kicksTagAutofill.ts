import { sheets_v4 } from 'googleapis';
import { pool } from '../../db.js';
import logger from '../../logger.js';
import { CR_API, normalizeTag } from '../../api/CR_API.js';
import { colToLetter, getAuthenticatedSheetsClient } from './statsUtil.js';
import { isGuildStatsCommandRunning } from '../../commands/stats_commands/stats.js';

const KICKS_BLOCK_WIDTH = 5;
const KICKS_DATA_ROWS = 50;
const DEFAULT_INTERVAL_MINUTES = 5;

/** Interval for the kicks tag autofill job (KICKS_TAG_AUTOFILL_INTERVAL_MINUTES, default 5 minutes). */
export function kicksTagAutofillIntervalMs(): number {
  const parsed = Number(process.env.KICKS_TAG_AUTOFILL_INTERVAL_MINUTES ?? DEFAULT_INTERVAL_MINUTES);
  const minutes = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_INTERVAL_MINUTES;
  return minutes * 60 * 1000;
}

/** Job tick: fills the 4k/5k Kicks sheets' tag slots from live clan members. */
export async function autofillKicksTags(): Promise<void> {
  const sheets = await getAuthenticatedSheetsClient();
  const guildsRes = await pool.query<{ guild_id: string; stats_spreadsheetid: string }>(`
      SELECT guild_id, stats_spreadsheetid
      FROM server_settings
      WHERE COALESCE(stats_spreadsheetid, '') <> ''
    `);

  for (const row of guildsRes.rows) {
    if (isGuildStatsCommandRunning(row.guild_id)) {
      logger.info(`Skipping kicks tag autofill for guild ${row.guild_id}; a /stats command is running`);
      continue;
    }
    await fillLeagueKicksSheet(sheets, row.guild_id, row.stats_spreadsheetid, '5k');
    await fillLeagueKicksSheet(sheets, row.guild_id, row.stats_spreadsheetid, '4k');
  }
}

async function fillLeagueKicksSheet(
  sheets: sheets_v4.Sheets,
  guildId: string,
  spreadsheetId: string,
  league: '5k' | '4k',
) {
  const sheetName = `${league} Kicks`;

  let headerRow: string[] = [];
  try {
    const headerRes = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A2:ZZ2`,
    });
    headerRow = (headerRes.data.values?.[0] as string[] | undefined) ?? [];
  } catch {
    // Sheet may not exist for this guild yet.
    return;
  }

  if (headerRow.length === 0) return;

  const clansRes = await pool.query<{ clantag: string; abbreviation: string }>(
    `SELECT clantag, LOWER(abbreviation) AS abbreviation FROM clans WHERE guild_id = $1`,
    [guildId],
  );
  const clanTagByAbbrev = new Map(clansRes.rows.map((r) => [r.abbreviation, r.clantag]));

  const updates: sheets_v4.Schema$ValueRange[] = [];

  for (let startCol = 0; startCol < headerRow.length; startCol += KICKS_BLOCK_WIDTH) {
    const abbrev = (headerRow[startCol] ?? '').trim();
    if (!abbrev || abbrev.toUpperCase() === 'L2W') continue;

    const clanTag = clanTagByAbbrev.get(abbrev.toLowerCase());
    if (!clanTag) continue;

    const clanRes = await CR_API.getClan(clanTag);
    if (!clanRes.ok) {
      logger.warn(
        `Skipping kicks autofill for ${league} ${abbrev} in guild ${guildId}: clan fetch failed (${clanRes.error.kind})`,
      );
      continue;
    }
    const clanData = clanRes.data;

    const tags = clanData.memberList.map((m) => normalizeTag(m.tag)).slice(0, KICKS_DATA_ROWS);
    const paddedTags = [...tags, ...Array(KICKS_DATA_ROWS - tags.length).fill('')];

    const tagColLetter = colToLetter(startCol + 2);
    updates.push({
      range: `${sheetName}!${tagColLetter}4:${tagColLetter}${3 + KICKS_DATA_ROWS}`,
      values: paddedTags.map((tag) => [tag]),
    });
  }

  if (updates.length === 0) return;

  await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId,
    requestBody: {
      valueInputOption: 'USER_ENTERED',
      data: updates,
    },
  });

  // logger.info(
  //   `Kicks tag autofill complete for guild ${guildId} ${league}: updated ${updates.length} clan block(s) in ${sheetName}`,
  // );
}
