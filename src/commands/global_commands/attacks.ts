import { SlashCommandBuilder, ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import { normalizeTag } from '../../api/CR_API.js';
import { clashApiErrorEmbed } from '../../utils/clashApiErrorEmbed.js';
import { pool } from '../../db.js';
import { Command } from '../../types/Command.js';
import { getRaceAttacksResult } from '../../features/race-tracking/index.js';
import { refreshRace } from '../../features/race-tracking/raceTracker.js';
import { buildAttacksEmbed } from '../../features/race-tracking/embedBuilders.js';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('attacks')
    .setDescription('Check the attacks remaining in this clan')
    .addStringOption((option) => option.setName('clantag').setDescription('#ABC123').setRequired(true)),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: '❌ This command must be used in a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    await interaction.deferReply();
    const userInput = interaction.options.getString('clantag') as string;
    const normalizedTag = normalizeTag(userInput);

    const clanRes = await pool.query(
      `SELECT clantag FROM clans WHERE guild_id = $1 AND (clantag = $2 OR LOWER(abbreviation) = LOWER($3))`,
      [guild.id, normalizedTag, userInput],
    );

    const fixedClantag = clanRes.rows.length > 0 ? clanRes.rows[0].clantag : normalizedTag;

    const refresh = await refreshRace(fixedClantag);
    if (refresh.kind === 'apiError') {
      await interaction.editReply({ embeds: [clashApiErrorEmbed(refresh.error)] });
      return;
    }

    const { raceId, raceData, seasonId, warWeek, endTime } = refresh.race;
    const attacks = await getRaceAttacksResult(guild.id, raceId, raceData, seasonId, warWeek);
    if (attacks.kind === 'apiUnavailable') {
      await interaction.editReply('❌ Failed to fetch attacks data. Please try again later.');
      return;
    }
    if (attacks.kind === 'none') {
      await interaction.editReply(`ℹ️ No active players found in ${raceData.clan.name}'s race.`);
      return;
    }

    // Build and send embed
    const embed = await buildAttacksEmbed(guild.id, attacks.data, raceData, endTime, false);
    await interaction.editReply({ embeds: [embed] });
  },
};

export default command;
