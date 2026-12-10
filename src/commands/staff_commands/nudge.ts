import { SlashCommandBuilder, ChatInputCommandInteraction, MessageFlags, EmbedBuilder } from 'discord.js';
import { Command } from '../../types/Command.js';
import { checkPerms } from '../../utils/checkPermissions.js';
import { normalizeTag } from '../../api/CR_API.js';
import { pool } from '../../db.js';
import { sendNudge } from '../../features/race-tracking/nudgeSend.js';
import { EmbedColor } from '../../types/EmbedUtil.js';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('nudge')
    .setDescription('Send a nudge to all members with attacks remaining in a clan')
    .addStringOption((option) => option.setName('clantag').setDescription('#ABC123').setRequired(true)),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    // const userId = interaction.user.id;

    if (!guild) {
      await interaction.reply({ content: '❌ This command must be used in a server.', flags: MessageFlags.Ephemeral });
      return;
    }

    const allowed = await checkPerms(interaction, 'command', 'either', {
      hideNoPerms: true,
      deferEphemeral: true,
    });
    if (!allowed) return;

    const userInput = interaction.options.getString('clantag') as string;
    const normalizedTag = normalizeTag(userInput);

    // Query clan data and race info
    const clanRes = await pool.query(
      `SELECT 
        c.guild_id,
        c.clantag, 
        c.clan_name, 
        c.nudge_method, 
        c.race_custom_nudge_message, 
        c.race_nudge_channel_id,
        c.staff_channel_id,
        c.race_nudge_start_hour, 
        c.race_nudge_start_minute, 
        c.race_nudge_interval_hours,
        c.race_nudge_hours_before_array,
        rr.race_id,
        rr.current_day,
        rr.current_week,
        rr.race_state,
        rr.end_time
       FROM clans c
       LEFT JOIN river_races rr ON c.clantag = rr.clantag 
         AND rr.race_state IN ('warDay', 'colosseum')
       WHERE c.guild_id = $1 
         AND (c.clantag = $2 OR LOWER(c.abbreviation) = LOWER($3))`,
      [guild.id, normalizedTag, userInput],
    );

    if (clanRes.rows.length === 0) {
      await interaction.editReply({
        content: `❌ Clan not found. Make sure it's added to your server with \`/add-clan\`.`,
      });
      return;
    }

    const clanData = clanRes.rows[0];

    if (clanData.nudge_method === 'disabled') {
      await interaction.editReply({
        content: `❌ Nudges are disabled for this clan. Enable them in \`/clan-settings\`.`,
      });
      return;
    }

    if (!clanData.race_nudge_channel_id) {
      await interaction.editReply({
        content: `❌ No nudge channel configured for this clan. Set one in \`/clan-settings\`.`,
      });
      return;
    }

    const clan = clanData;
    const apiDown = new EmbedBuilder()
      .setDescription('🚧 *The Clash Royale API is having issues right now. Please try again in a few minutes.*')
      .setColor('Orange');

    try {
      const result = await sendNudge(interaction.client, clan, { kind: 'manual', senderId: interaction.user.id });
      switch (result.kind) {
        case 'sent':
        case 'allDone':
          await interaction.editReply(`✅ Nudge sent to <#${clan.race_nudge_channel_id}>!`);
          return;
        case 'trainingDay':
          await interaction.editReply({
            embeds: [new EmbedBuilder().setDescription('Today is a training day. No Nudges').setColor(EmbedColor.FAIL)],
          });
          return;
        case 'pastFinishLine':
          await interaction.editReply({
            embeds: [
              new EmbedBuilder()
                .setDescription('This clan has already completed the boat (10k+ fame). No Nudges')
                .setColor(EmbedColor.FAIL),
            ],
          });
          return;
        case 'apiUnavailable':
          await interaction.editReply({ embeds: [apiDown] });
          return;
        case 'channelMissing':
          await interaction.editReply(
            `❌ I can't find or post in the nudge channel <#${result.channelId}>. Check it in \`/clan-settings\`.`,
          );
          return;
      }
    } catch (error) {
      console.error('Error sending nudge:', error);
      await interaction.editReply('❌ Failed to send nudge. Check bot permissions and channel configuration.');
    }
  },
};

export default command;
