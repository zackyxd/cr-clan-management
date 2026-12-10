import { clashApiErrorEmbed } from '../../utils/clashApiErrorEmbed.js';
import {
  ActionRowBuilder,
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  User,
} from 'discord.js';
import { Command } from '../../types/Command.js';
import { EmbedColor } from '../../types/EmbedUtil.js';
import { pool } from '../../db.js';
import fastq from 'fastq';
import { CR_API, type PlayerResult } from '../../api/CR_API.js';
import { formatPlayerData } from '../../api/FORMAT_DATA.js';
import { playerEmbedCache } from '../../cache/playerEmbedCache.js';
import { makeCustomId } from '../../utils/customId.js';
import { updateUsernameIfChanged } from '../../services/usernameTracking.js';

const command: Command = {
  data: new SlashCommandBuilder()
    .setName('players')
    .setDescription("Check out a player's linked accounts in a server")
    .addUserOption((option) =>
      option.setName('user').setDescription('The @user you would like to check').setRequired(true),
    ),
  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.reply({ content: '❌ This command must be used in a server.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply();

    // Grab user, even if not in guild
    const user: User | null = interaction.options.getUser('user');
    if (!user) {
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setDescription('**This user does not exist. Contact @Zacky if this is incorrect.**')
            .setColor(EmbedColor.FAIL),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const discordId = user.id;
    const userPlayertagsQuery = await pool.query(
      `
      SELECT playertag, current_username
      FROM user_playertags
      WHERE guild_id = $1
      AND discord_id = $2
      `,
      [guild.id, discordId],
    );

    const playertagData = userPlayertagsQuery.rows;
    const storedUsernames = new Map<string, string>(
      playertagData.map((row: { playertag: string; current_username: string | null }) => [
        row.playertag,
        row.current_username ?? '',
      ]),
    );
    if (playertagData.length === 0) {
      const emptyTagsEmbed = new EmbedBuilder()
        .setDescription(`There were no playertags linked to <@${discordId}>.`)
        .setColor(EmbedColor.FAIL);
      await interaction.editReply({ embeds: [emptyTagsEmbed] });
      return;
    }

    // Set concurrency to x at a time
    // TODO Fix since api client handles limits
    const queue = fastq.promise(fetchPlayerWorker, 5);

    // Add all playertags to queue and collect results
    const results: PlayerResult[] = await Promise.all(
      playertagData.map((row) => queue.push(row.playertag)),
    );

    // Update usernames for successfully fetched players
    const client = await pool.connect();
    try {
      for (const result of results) {
        if (result.ok) {
          // Successfully fetched player data - update username if changed
          await updateUsernameIfChanged(client, guild.id, result.data.tag, result.data.name);
        }
      }
    } finally {
      client.release();
    }

    // Sort by expLevel -> Name
    results.sort((a, b) => {
      const aLevel = a.ok ? a.data.expLevel : 0;
      const bLevel = b.ok ? b.data.expLevel : 0;

      if (bLevel !== aLevel) return bLevel - aLevel;

      const aName = a.ok ? a.data.name : a.error.tag;
      const bName = b.ok ? b.data.name : b.error.tag;

      return aName.localeCompare(bName);
    });

    const select = new StringSelectMenuBuilder()
      .setCustomId(makeCustomId(`s`, `players_select`, guild.id, { extra: [discordId] }))
      .setPlaceholder('Select a player');

    const embedMap = new Map<string, EmbedBuilder>();
    let firstEmbed: EmbedBuilder | undefined;
    for (const result of results) {
      if (result.ok) {
        const player = result.data;
        const embed = formatPlayerData(player);

        if (embed) {
          embed.setFooter({
            text: `${user.globalName || user.username} | ${player.tag}`,
            iconURL: user.displayAvatarURL(),
          });
          if (!firstEmbed) firstEmbed = embed;
          embedMap.set(player.tag, embed);
          if (results.length !== 1) {
            select.addOptions(
              new StringSelectMenuOptionBuilder().setLabel(player.name).setDescription(player.tag).setValue(player.tag),
            );
          }
        }
      } else {
        const { error } = result;
        const errorEmbed = clashApiErrorEmbed(error);
        embedMap.set(error.tag, errorEmbed);
        const previousName = storedUsernames.get(error.tag) || 'Unknown';
        select.addOptions(
          new StringSelectMenuOptionBuilder()
            .setLabel(`${previousName} (Banned)`)
            .setDescription(error.tag || 'Unknown')
            .setValue(error.tag),
        );
        if (!firstEmbed) firstEmbed = errorEmbed;
      }
    }
    playerEmbedCache.set(interaction.id, embedMap);
    let row = null;
    if (results.length !== 1) {
      row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
    }
    // TODO fix needing firstEmbed to do this, it should always exist
    if (!firstEmbed) {
      const noFirstEmbed = new EmbedBuilder()
        .setDescription(`Error showing the first player on the list. Contact Zacky`)
        .setColor(EmbedColor.FAIL);
      await interaction.editReply({ embeds: [noFirstEmbed] });
      return;
    }
    await interaction.editReply({ embeds: [firstEmbed], components: row ? [row] : [] });

    // Remove components after 5 minutes so select menu doesn't stay forever
    setTimeout(
      async () => {
        try {
          await interaction.editReply({ components: [] });
        } catch (error) {
          // Message might have been deleted or interaction expired
          console.warn(`Could not remove components from /players command: ${error}`);
        }
      },
      5 * 60 * 1000,
    );
  },
};
// TODO if no linked accounts, have it check tickets for any tags just not linked yet.

async function fetchPlayerWorker(playertag: string) {
  return CR_API.getPlayer(playertag);
}

export default command;
