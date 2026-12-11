import 'dotenv-flow/config';
import { Client, Collection, GatewayIntentBits, Events, ActivityType } from 'discord.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Command } from './types/Command.ts';
import { insert_guilds_on_startup, remove_guilds_on_startup, sync_default_features } from './services/guilds.js';
import logger from './logger.js';
import { pool } from './db.js';
import { scheduleJob, stopAllJobs } from './infrastructure/scheduler/scheduleJob.js';
import {
  checkExpiredInvites,
  updateInviteMemberCounts,
  INVITE_EXPIRY_CHECK_MS,
  INVITE_MEMBER_COUNT_UPDATE_MS,
} from './features/clan-invites/jobs.js';
import { runNudgeTick } from './features/race-tracking/nudgeJob.js';
import { refreshAllRaces } from './features/race-tracking/raceRefreshJob.js';
import { catchUpMissedDailyResets, resetAllGuildFlags, DAILY_RESET_CRON } from './features/race-tracking/dailyReset.js';
import { registerWarDayEndedHandlers } from './features/race-tracking/warDayEndedHandlers.js';
import { EmojiManager } from './services/EmojiManager.js';
import { checkClanActivityBatch } from './features/clan-logs/index.js';
import { autofillKicksTags, kicksTagAutofillIntervalMs } from './features/stats/kicksTagAutofill.js';
import { autofillLineupsCurClan, lineupsAutofillIntervalMs } from './features/stats/lineupsAutofill.js';
// import { TwentyWinChallengeTracker, TWENTY_WIN_TICK_MS } from './features/twenty-win-challenge/tracker.js';
import { memberChannelService } from './features/member-channels/service.js';
import { playerEmbedCache } from './cache/playerEmbedCache.js';
import { averagesDataCache } from './cache/averagesDataCache.js';
import { SESSION_CLEANUP_INTERVAL_MINUTES } from './config/constants.js';

// import { isDev, isProd } from './utils/env.js';

logger.info(`🌱 Environment: ${process.env.NODE_ENV || 'development (default)'}`);

// Global error handlers to prevent crashes
process.on('unhandledRejection', (error: Error) => {
  logger.error('Unhandled Rejection:', error);
  // Don't exit the process, just log the error
});

process.on('uncaughtException', (error: Error) => {
  logger.error('Uncaught Exception:', error);
  // For uncaught exceptions, we should exit as the process state is unknown
  process.exit(1);
});

/** Grace period for in-flight job ticks on shutdown. Keep below pm2's kill_timeout (ecosystem.config.cjs). */
const SHUTDOWN_GRACE_MS = 10_000;
let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received; stopping scheduled jobs`);
  try {
    await stopAllJobs({ graceMs: SHUTDOWN_GRACE_MS });
    await client.destroy();
    await pool.end();
  } catch (error) {
    logger.error('Error during shutdown:', error);
  } finally {
    process.exit(0);
  }
}
process.once('SIGINT', (signal) => void shutdown(signal));
process.once('SIGTERM', (signal) => void shutdown(signal));

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
});
client.commands = new Collection();
client.cooldowns = new Collection();

// Get __dirname in ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Recursively find all .ts/.js files in commands directory
function getCommandFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...getCommandFiles(fullPath));
    } else if (entry.isFile() && ['.ts', '.js'].includes(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }

  return files;
}

// Load command modules
const commandsPath = path.join(__dirname, 'commands');
const commandFiles = getCommandFiles(commandsPath);

for (const file of commandFiles) {
  const fileUrl = pathToFileURL(file).href;
  const command: Command = (await import(fileUrl)).default;
  if (command?.disabled) continue;
  if (command && command.data && typeof command.execute === 'function') {
    client.commands.set(command.data.name, command);
  } else {
    logger.warn(`Skipping invalid command file: ${file}`);
  }
}

client.once(Events.ClientReady, async (c) => {
  logger.info(`✅ Ready! Logged in as ${c.user.tag}`);
  c.user.setActivity({
    name: 'over clans',
    type: ActivityType.Watching,
  });

  // Post day summaries and reset custom nudge messages whenever a war day ends
  registerWarDayEndedHandlers(c);

  // Initialize emoji manager
  try {
    await EmojiManager.initialize(c);
  } catch (error) {
    logger.error('Failed to initialize EmojiManager:', error);
    // Don't exit - bot can run without emojis, they'll just show as :name:
  }

  const dbClient = await pool.connect();
  try {
    await dbClient.query('BEGIN');
    await insert_guilds_on_startup(dbClient, client.guilds.cache);
    await remove_guilds_on_startup(dbClient, client.guilds.cache);
    await sync_default_features(dbClient);
    await dbClient.query('COMMIT');
  } catch (error) {
    await dbClient.query('ROLLBACK');
    logger.error('Failed during guild sync on startup:', error);
  } finally {
    dbClient.release();
  }

  // Scheduled jobs. Cron is UTC; a tick that fires while the previous one runs is skipped.
  scheduleJob({
    name: 'invite-expiry',
    everyMs: INVITE_EXPIRY_CHECK_MS,
    runOnStart: true,
    tick: () => checkExpiredInvites(c),
  });
  scheduleJob({
    name: 'invite-member-counts',
    everyMs: INVITE_MEMBER_COUNT_UPDATE_MS,
    tick: () => updateInviteMemberCounts(c),
  });

  // Race tracking: refresh every clan's race (training days every 5 min), and send automatic nudges.
  scheduleJob({ name: 'race-refresh', cron: '* * * * *', tick: () => refreshAllRaces() });
  scheduleJob({ name: 'nudges', cron: '* * * * *', tick: (ctx) => runNudgeTick(c, ctx) });

  // Reset user flags (attacking late, replace me) at the war-day boundary; catch up first if one was missed.
  await catchUpMissedDailyResets();
  scheduleJob({ name: 'daily-reset', cron: DAILY_RESET_CRON, tick: () => resetAllGuildFlags() });

  // Clan activity logs: 20 clans per minute, so each clan is checked roughly every 3 minutes.
  scheduleJob({ name: 'clan-activity', cron: '* * * * *', tick: () => checkClanActivityBatch(c) });

  // Stats sheets: kicks tag slots from live clan members, Cur. Clan column from DB snapshots.
  scheduleJob({
    name: 'kicks-tag-autofill',
    everyMs: kicksTagAutofillIntervalMs(),
    runOnStart: true,
    tick: () => autofillKicksTags(),
  });
  scheduleJob({
    name: 'lineups-autofill',
    everyMs: lineupsAutofillIntervalMs(),
    runOnStart: true,
    tick: () => autofillLineupsCurClan(),
  });

  // 20 win challenge (posts 17-20 win images for members with the challenge roles). Turned off.
  // const twentyWinTracker = TwentyWinChallengeTracker.fromEnv(c);
  // if (twentyWinTracker) {
  //   scheduleJob({ name: 'twenty-win-challenge', everyMs: TWENTY_WIN_TICK_MS, runOnStart: true, tick: () => twentyWinTracker.tick() });
  // }

  // In-memory expiry
  scheduleJob({
    name: 'member-channel-sessions-cleanup',
    everyMs: SESSION_CLEANUP_INTERVAL_MINUTES * 60 * 1000,
    tick: () => memberChannelService.cleanupExpiredSessions(),
  });
  scheduleJob({ name: 'player-embed-cache-cleanup', everyMs: 2 * 60 * 1000, tick: () => playerEmbedCache.cleanup() });
  scheduleJob({ name: 'averages-cache-cleanup', everyMs: 2 * 60 * 1000, tick: () => averagesDataCache.cleanup() });
});

// NOTE: Old interaction handling moved to events/interactionCreate.ts with new feature-based dispatcher
// client.on('interactionCreate', async (interaction) => {
//   if (interaction.isButton())
//     return handleButtonInteraction(interaction);
//   } else if (interaction.isModalSubmit()) {
//     return handleModalInteraction(interaction);
//   } else if (interaction.isStringSelectMenu()) {
//     return handleSelectMenuInteraction(interaction);
//   }
// });

// Register events
const eventsPath = path.join(__dirname, 'events');
const eventFiles = fs.readdirSync(eventsPath).filter((file) => file.endsWith('.ts') || file.endsWith('.js'));

for (const file of eventFiles) {
  const filePath = path.join(eventsPath, file);
  const { event } = await import(filePath); // dynamic import must match your export

  if (event.once) {
    client.once(event.name, (...args) => event.execute(...args));
  } else {
    client.on(event.name, (...args) => event.execute(...args));
  }
}

client.login(process.env.TOKEN);
