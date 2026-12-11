/**
 * Race refresh job tick (run every minute, UTC).
 * Refreshes the river race of every tracked clan: every minute on war/colosseum days, every
 * TRAINING_DAY_INTERVAL_MINUTES on training days.
 */

import { pool } from '../../db.js';
import logger from '../../logger.js';
import { refreshRace } from './raceTracker.js';

const TRAINING_DAY_INTERVAL_MINUTES = 5;

export async function refreshAllRaces(now = new Date()): Promise<void> {
  // Get unique clantags with their current race state and last check time
  const result = await pool.query(
    `
    SELECT
      MIN(c.guild_id) as guild_id,
      c.clantag,
      MAX(c.clan_name) as clan_name,
      array_agg(DISTINCT c.guild_id) as tracking_guilds,
      MAX(rr.race_state) as race_state,
      MAX(rr.last_check) as last_check
    FROM clans c
    LEFT JOIN river_races rr ON c.clantag = rr.clantag
      AND rr.current_week = (SELECT MAX(current_week) FROM river_races WHERE clantag = c.clantag)
    GROUP BY c.clantag
    ORDER BY c.clantag
    `,
  );

  for (const clan of result.rows) {
    try {
      // Skip training day clans if they were checked recently
      if (clan.race_state === 'training' && clan.last_check) {
        const minutesSinceLastCheck = (now.getTime() - new Date(clan.last_check).getTime()) / (1000 * 60);
        if (minutesSinceLastCheck < TRAINING_DAY_INTERVAL_MINUTES) continue;
      }

      // Update race data once per clan (shared across guilds)
      const refresh = await refreshRace(clan.clantag);
      if (refresh.kind === 'apiError') {
        logger.warn(`Failed to update race for ${clan.clan_name} (${clan.clantag}): CR API ${refresh.error.kind}`);
      }
    } catch (error) {
      logger.error(`Error updating race for ${clan.clan_name} (${clan.clantag}):`, error);
    }
  }
}
