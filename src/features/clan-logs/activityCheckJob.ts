/**
 * Clan activity check job
 *
 * Runs every minute and checks clans for activity changes.
 * Uses distributed scheduling to spread API calls evenly over time.
 *
 * Algorithm:
 * - Every minute, fetch N clans that are due for checking
 * - Check each clan and update their last_activity_check_at
 * - With proper N value, all clans are checked approximately every 3 minutes
 */

import { Client } from 'discord.js';
import { pool } from '../../db.js';
import { buildGetClansForActivityCheck } from '../../sql_queries/clans.js';
import { checkClanActivity } from './service.js';
import type { ClanActivityData } from './types.js';

/**
 * Job tick (every minute): check a batch of clans that are due for checking.
 *
 * Target: Check each clan approximately every 3 minutes
 * With ~60 clans and 20 per batch, all clans checked in 3 batches = 3 minutes
 */
export async function checkClanActivityBatch(client: Client): Promise<void> {
  // Get clans that need checking (ordered by oldest check first)
  // TODO if a lot more clans added
  const query = buildGetClansForActivityCheck(20); // Check 20 clans per minute
  const result = await pool.query<ClanActivityData>(query);

  await Promise.all(result.rows.map((clanData) => checkClanActivity(client, clanData)));
}
