import {
  ButtonInteraction,
  EmbedBuilder,
  GuildMember,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  TextChannel,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} from 'discord.js';
import { ParsedCustomId } from '../../types/ParsedCustomId.js';
import { checkPerms, isStaffMember } from '../../utils/checkPermissions.js';
import { CR_API } from '../../api/CR_API.js';
import { formatPlayerData } from '../../api/FORMAT_DATA.js';
import logger from '../../logger.js';
import { ticketService } from './service.js';
import { makeCustomId } from '../../utils/customId.js';
import { pool } from '../../db.js';
import { buildFindLinkedDiscordId, buildUpsertRelinkPlayertag } from '../../sql_queries/users.js';
import { EmbedColor } from '../../types/EmbedUtil.js';
import { sendTicketButton } from './events/channelCreate.js';

export class TicketInteractionRouter {
  /**
   * Handle ticket button interactions
   */
  static async handleButton(interaction: ButtonInteraction, parsed: ParsedCustomId): Promise<void> {
    const { action, guildId } = parsed;

    switch (action) {
      case 'ticketPlayertagsOpenModal': {
        // Anyone can enter playertags - no permission check needed, but staff get an extra option
        const isStaff = await isStaffMember(interaction, 'either');
        await this.showPlayertagsModal(interaction, guildId, isStaff);
        break;
      }
      case 'ticketsRelinkUser': {
        // Staff only - check permissions
        const allowed = await checkPerms(interaction, 'button', 'either', {
          hideNoPerms: true,
          skipDefer: true,
        });
        if (!allowed) return;
        await this.relinkUser(interaction, parsed);
        break;
      }
      case 'ticket_openclose': {
        // Staff only - check permissions
        const allowed = await checkPerms(interaction, 'button', 'either', {
          hideNoPerms: true,
          skipDefer: false,
        });
        if (!allowed) return;
        const channelId = parsed.extra?.[0];
        await this.changeTicketStatus(interaction, guildId, channelId);
        break;
      }
      case 'ticket_append': {
        // Staff only - check permissions
        const allowed = await checkPerms(interaction, 'button', 'either', {
          hideNoPerms: true,
          skipDefer: true,
        });
        if (!allowed) return;
        const channelId = parsed.extra?.[0];
        await this.showAppendModal(interaction, guildId, channelId);
        break;
      }
      case 'ticket_welcome_info': {
        if (!parsed.ownerId) {
          await interaction.reply({ content: 'Unknown @user owner.', flags: MessageFlags.Ephemeral });
          return;
        }
        await this.showWelcomeInfo(interaction, guildId, parsed.ownerId);
        break;
      }
      case 'ticket_resend_playertag_button': {
        if (interaction.channel instanceof TextChannel && interaction.guild) {
          interaction.reply({ content: '✅ Playertag button resent.', flags: MessageFlags.Ephemeral });
          await sendTicketButton(interaction.channel, guildId);
        } else {
          await interaction.reply({
            content:
              '❌ This resend playertag button can only be used in a text channel. If a mistake, contact @Zacky.',
            flags: MessageFlags.Ephemeral,
          });
        }
        break;
      }

      default:
        await interaction.reply({
          content: 'Unknown ticket action.',
          flags: MessageFlags.Ephemeral,
        });
    }
  }

  /**
   * Route ticket modal submissions to their specific handlers
   */
  static async handleModalSubmit(interaction: ModalSubmitInteraction, parsed: ParsedCustomId): Promise<void> {
    const { action, guildId } = parsed;

    switch (action) {
      case 'ticketPlayertagsOpenModal': {
        const targetMember = interaction.fields.fields.has('memberInput')
          ? interaction.fields.getSelectedUsers('memberInput', true).first()
          : undefined;
        const ownerId = targetMember?.id ?? interaction.user.id;

        const res = await pool.query(
          `SELECT is_closed, created_by FROM tickets WHERE guild_id = $1 AND channel_id = $2`,
          [guildId, interaction.channelId],
        );
        const ticketData = res.rows[0];
        const isClosed = ticketData?.is_closed === true;
        const existingOwner = ticketData?.created_by;

        if (existingOwner && existingOwner !== ownerId) {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          await interaction.editReply({
            content: 'Someone has already uploaded their playertags to this ticket. Please make your own ticket.',
          });
          return;
        }

        await interaction.deferReply({ flags: isClosed ? MessageFlags.Ephemeral : undefined });
        await this.handlePlayertagsSubmit(interaction, guildId, Boolean(existingOwner), ownerId);
        break;
      }

      case 'ticketAppendModal': {
        const allowed = await checkPerms(interaction, 'modal', 'either', {
          hideNoPerms: true,
          deferEphemeral: true,
        });
        if (!allowed) return;
        await this.handleAppendSubmit(interaction, guildId);
        break;
      }

      default:
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        await interaction.editReply({ content: 'Unknown ticket modal action.' });
    }
  }

  /**
   * Handle select menu interactions
   */
  static async handleSelectMenu(_interaction: StringSelectMenuInteraction, _parsed: ParsedCustomId): Promise<void> {
    // No select menus for tickets yet
  }

  /**
   * Show modal for entering playertags
   */
  private static async showPlayertagsModal(
    interaction: ButtonInteraction,
    guildId: string,
    isStaff: boolean,
  ): Promise<void> {
    let modal: ModalBuilder;
    if (isStaff) {
      modal = new ModalBuilder()
        .setCustomId(makeCustomId('m', 'ticketPlayertagsOpenModal', guildId))
        .setTitle('Enter their Clash Royale playertag(s) here.')
        .addLabelComponents(
          new LabelBuilder()
            .setLabel('Select the member who made the ticket')
            .setDescription('Choose Discord member from list')
            .setUserSelectMenuComponent(
              new UserSelectMenuBuilder().setCustomId('memberInput').setMaxValues(1).setRequired(true),
            ),
          new LabelBuilder()
            .setLabel('Separate multiple tags by spaces')
            .setTextInputComponent(
              new TextInputBuilder()
                .setCustomId('input')
                .setPlaceholder('#ABC123 #DEF456 #GHI789')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true),
            ),
        );
    } else {
      modal = new ModalBuilder()
        .setCustomId(makeCustomId('m', 'ticketPlayertagsOpenModal', guildId))
        .setTitle('Enter your Clash Royale playertag(s) here.')
        .addLabelComponents(
          new LabelBuilder()
            .setLabel('Separate multiple tags by spaces')
            .setTextInputComponent(
              new TextInputBuilder()
                .setCustomId('input')
                .setPlaceholder('#ABC123 #DEF456 #GHI789')
                .setStyle(TextInputStyle.Paragraph)
                .setRequired(true),
            ),
        );
    }

    await interaction.showModal(modal);
  }

  /**
   * Show modal for appending text to ticket name
   */
  private static async showAppendModal(
    interaction: ButtonInteraction,
    guildId: string,
    channelId: string,
  ): Promise<void> {
    const modal = new ModalBuilder()
      .setCustomId(makeCustomId('m', 'ticketAppendModal', guildId, { extra: [channelId] }))
      .setTitle('Append to Ticket Name')
      .addLabelComponents(
        new LabelBuilder()
          .setLabel('Text to add to channel name')
          .setTextInputComponent(
            new TextInputBuilder()
              .setCustomId('input')
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(50),
          ),
      );

    await interaction.showModal(modal);
  }

  private static async relinkUser(interaction: ButtonInteraction, parsed: ParsedCustomId): Promise<void> {
    const { guildId, extra } = parsed;
    const [originalDiscordId, playertag] = extra || [];
    if (!originalDiscordId || !playertag) {
      await interaction.reply({
        content: 'Invalid relink data.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferUpdate();

    const client = await pool.connect();
    await client.query('BEGIN');
    try {
      // Old account
      const currentDiscordIdQuery = await client.query(buildFindLinkedDiscordId(guildId, playertag));
      const currentDiscordId = currentDiscordIdQuery.rows[0].discord_id;

      // Fetch player data to get username
      const playerRes = await CR_API.getPlayer(playertag);
      if (!playerRes.ok) {
        await interaction.editReply({
          content: `⚠️ Could not fetch data for ${playertag}: ${playerRes.error.reason}`,
        });
        await client.query('ROLLBACK');
        return;
      }
      const playerData = playerRes.data;

      // New account - relink to new discord id
      const relinkQuery = buildUpsertRelinkPlayertag(guildId, originalDiscordId, playertag, playerData.name);
      const relinkRes = await client.query(relinkQuery);
      const newDiscordId = relinkRes.rows[0].new_discord_id;

      if (currentDiscordId !== newDiscordId) {
        const playerEmbed = formatPlayerData(playerData);
        if (!playerEmbed) {
          await interaction.editReply({ content: 'There was an error with showing player data' });
          await client.query('ROLLBACK');
          return;
        }

        const getUser = await interaction.guild?.members.fetch(newDiscordId);
        playerEmbed?.setFooter({ text: `Relinked | ${playertag}`, iconURL: getUser?.displayAvatarURL() });
        await interaction.editReply({ embeds: [playerEmbed], components: [] });
        await interaction.followUp({
          content: `The playertag \`${playertag}\` has been relinked from <@${currentDiscordId}> → <@${newDiscordId}>`,
          flags: MessageFlags.Ephemeral,
        });

        // Handle renaming if enabled
        try {
          if (!interaction.guild) {
            await client.query('COMMIT');
            return;
          }

          const renameEnabled = await client.query(
            `
            SELECT rename_players
            FROM link_settings
            WHERE guild_id = $1
            `,
            [interaction.guild.id],
          );

          if (renameEnabled.rows[0]?.['rename_players']) {
            const member: GuildMember | null = await interaction.guild.members.fetch(newDiscordId).catch(() => null);

            if (!member) {
              await interaction.followUp({
                embeds: [
                  new EmbedBuilder().setDescription('**This user is not in this server.**').setColor(EmbedColor.FAIL),
                ],
                flags: MessageFlags.Ephemeral,
              });
            } else {
              await member.setNickname(playerData.name);
            }
          }
        } catch (error) {
          await interaction.followUp({
            content: `Could not rename this player.`,
            flags: MessageFlags.Ephemeral,
          });
          logger.warn('Failed to rename player:', error);
        }

        await client.query('COMMIT');
        await ticketService.sendLog(
          interaction.client,
          guildId,
          'Playertag Relinked',
          `Playertag \`${playertag}\` relinked from <@${currentDiscordId}> → <@${newDiscordId}>\n-# By <@${interaction.user.id}>`,
        );
      } else {
        await client.query('ROLLBACK');
        await interaction.editReply({
          content: `There was an error with relinking...try again or contact @Zacky`,
        });
      }
    } catch (error) {
      logger.error(`Error in relinkUser: ${error}`);
      await client.query('ROLLBACK');
      await interaction.followUp({
        content: `Error with relinking: ${error}`,
        flags: MessageFlags.Ephemeral,
      });
    } finally {
      client.release();
    }
  }

  private static async handlePlayertagsSubmit(
    interaction: ModalSubmitInteraction,
    guildId: string,
    isUpdate: boolean,
    ownerId: string,
  ): Promise<void> {
    const rawInput = interaction.fields.getTextInputValue('input');

    const res = await pool.query(
      `
      SELECT is_closed FROM tickets WHERE guild_id = $1 AND channel_id = $2
    `,
      [guildId, interaction.channelId],
    );
    const ticketData = res.rows[0];
    if (ticketData && ticketData.is_closed === true) {
      await interaction.editReply({
        content: 'This ticket is currently closed from accepting new links. Please ask for it to be reopened.',
      });
      return;
    }
    // Split by any whitespace or comma, then normalize each tag
    const inputTags = rawInput.split(/[\s,]+/).filter((tag) => tag.length >= 3 && tag.length <= 13);

    // Remove empty strings, normalize, and deduplicate
    const normalizedTags = [
      ...new Set(inputTags.map((tag) => CR_API.normalizeTag(tag)).filter((tag) => tag && tag.length > 1)),
    ];

    if (normalizedTags.length === 0) {
      await interaction.editReply({ content: 'No valid playertags provided.' });
      return;
    }

    if (!interaction.channelId) {
      await interaction.editReply({ content: 'Could not determine channel ID.' });
      return;
    }

    // Add playertags via service
    const result = await ticketService.addPlayertags({
      guildId,
      channelId: interaction.channelId,
      playertags: normalizedTags,
      userId: ownerId,
    });

    if (!result.success) {
      await interaction.editReply({
        content: result.error || 'Failed to add playertags.',
      });
      return;
    }

    // Rename the ticket owner's nickname to their first playertag's in-game name,
    // but only on the initial submission that establishes ticket ownership.
    if (!isUpdate && result.firstPlayerName) {
      try {
        const renameEnabled = await pool.query(
          `
          SELECT rename_players
          FROM link_settings
          WHERE guild_id = $1
          `,
          [guildId],
        );

        if (renameEnabled.rows[0]?.['rename_players'] && interaction.guild) {
          const member: GuildMember | null = await interaction.guild.members.fetch(ownerId).catch(() => null);

          if (member) {
            await member.setNickname(result.firstPlayerName).catch((error) => {
              logger.warn('Failed to rename ticket owner on submit:', error);
            });
          }
        }
      } catch (error) {
        logger.warn('Error checking rename_players setting for ticket submit:', error);
      }
    }

    // Send response with embeds
    if (result.embeds && result.embeds.length > 0) {
      const allEmbeds = [...result.embeds, ...(result.invalidEmbeds || [])];

      // Filter out embeds that exceed Discord's 6000 character limit
      const getEmbedSize = (embed: EmbedBuilder) => {
        const data = embed.data;
        let size = 0;
        if (data.title) size += data.title.length;
        if (data.description) size += data.description.length;
        if (data.footer?.text) size += data.footer.text.length;
        if (data.author?.name) size += data.author.name.length;
        if (data.fields) {
          data.fields.forEach((field) => {
            size += field.name.length + field.value.length;
          });
        }
        return size;
      };

      // Create batches respecting both count (max 10) and size (max 6000 total) limits
      const batches: EmbedBuilder[][] = [];
      let currentBatch: EmbedBuilder[] = [];
      let currentBatchSize = 0;

      for (const embed of allEmbeds) {
        const embedSize = getEmbedSize(embed);

        // Skip embeds that are individually too large
        if (embedSize > 6000) {
          logger.warn(`Individual embed exceeds 6000 characters (${embedSize}), skipping`);
          continue;
        }

        // Check if adding this embed would exceed limits
        if (currentBatch.length >= 10 || (currentBatch.length > 0 && currentBatchSize + embedSize > 6000)) {
          // Start a new batch
          if (currentBatch.length > 0) {
            batches.push(currentBatch);
          }
          currentBatch = [embed];
          currentBatchSize = embedSize;
        } else {
          // Add to current batch
          currentBatch.push(embed);
          currentBatchSize += embedSize;
        }
      }

      // Add the last batch if it has embeds
      if (currentBatch.length > 0) {
        batches.push(currentBatch);
      }

      if (batches.length === 0) {
        await interaction.editReply({
          content: `**Playertags added by <@${interaction.user.id}>** but embeds are too large to display. Check the database.`,
        });
      } else {
        // Send first batch as edit reply
        await interaction.editReply({
          content: `**These are the entered playertags for <@${ownerId}>**`,
          embeds: batches[0],
        });

        // Send remaining batches as follow-ups
        for (let i = 1; i < batches.length; i++) {
          await interaction.followUp({
            embeds: batches[i],
          });
        }
      }

      await ticketService.sendLog(
        interaction.client,
        guildId,
        isUpdate ? '📬 Updated Ticket' : '📬 New Ticket',
        `<@${interaction.user.id}> ${isUpdate ? 'added playertags to' : 'created'} a ticket with the following playertags:\n${normalizedTags.join('\n')}`,
      );
    } else if (result.invalidEmbeds && result.invalidEmbeds.length > 0) {
      // Helper function to get embed size (same as above)
      const getEmbedSize = (embed: EmbedBuilder) => {
        const data = embed.data;
        let size = 0;
        if (data.title) size += data.title.length;
        if (data.description) size += data.description.length;
        if (data.footer?.text) size += data.footer.text.length;
        if (data.author?.name) size += data.author.name.length;
        if (data.fields) {
          data.fields.forEach((field) => {
            size += field.name.length + field.value.length;
          });
        }
        return size;
      };

      // Create batches respecting both count and size limits
      const batches: EmbedBuilder[][] = [];
      let currentBatch: EmbedBuilder[] = [];
      let currentBatchSize = 0;

      for (const embed of result.invalidEmbeds) {
        const embedSize = getEmbedSize(embed);

        if (embedSize > 6000) {
          logger.warn(`Invalid embed exceeds 6000 characters (${embedSize}), skipping`);
          continue;
        }

        if (currentBatch.length >= 10 || (currentBatch.length > 0 && currentBatchSize + embedSize > 6000)) {
          if (currentBatch.length > 0) {
            batches.push(currentBatch);
          }
          currentBatch = [embed];
          currentBatchSize = embedSize;
        } else {
          currentBatch.push(embed);
          currentBatchSize += embedSize;
        }
      }

      if (currentBatch.length > 0) {
        batches.push(currentBatch);
      }

      if (batches.length > 0) {
        await interaction.editReply({
          content: `Hey <@${interaction.user.id}>, the following playertags are invalid:`,
          embeds: batches[0],
        });

        for (let i = 1; i < batches.length; i++) {
          await interaction.followUp({
            content: '-# continue from above',
            embeds: batches[i],
          });
        }
      }
    } else {
      await interaction.editReply({
        content: 'All playertags were already added to this ticket.',
      });
    }
  }

  /**
   * Handle append modal submission
   */
  private static async handleAppendSubmit(interaction: ModalSubmitInteraction, guildId: string): Promise<void> {
    const textWanted = interaction.fields.getTextInputValue('input');

    if (!interaction.channelId) {
      await interaction.editReply({ content: 'Could not determine channel ID.' });
      return;
    }

    const channel = await interaction.guild?.channels.fetch(interaction.channelId);
    const originalChannelName = channel?.name;
    if (!originalChannelName) {
      await interaction.editReply({ content: 'Could not fetch channel information.' });
      return;
    }

    // Fetch ticket info
    const { rows } = await pool.query(
      `
      SELECT initial_ticket_name, appended_at
      FROM tickets
      WHERE guild_id = $1 AND channel_id = $2
      `,
      [guildId, interaction.channelId],
    );

    if (rows.length === 0) {
      await interaction.editReply({
        content: 'This is not a channel you can append to. It must be a ticket channel.',
      });
      return;
    }

    const ticket = rows[0];

    // Check cooldown (10 minutes)
    const now = new Date();
    if (ticket?.appended_at) {
      const diff = now.getTime() - new Date(ticket.appended_at).getTime();
      if (diff < 10 * 60 * 1000) {
        // 10 minutes
        await interaction.editReply({
          content: `⚠️ You can only append to the ticket name once every 10 minutes. Try again in <t:${Math.floor((now.getTime() + (10 * 60 * 1000 - diff)) / 1000)}:R>`,
        });
        return;
      }
    }

    const originalName = ticket?.initial_ticket_name ?? channel?.name ?? '';

    // Append the new text
    const newName = originalName + ' ' + textWanted;

    try {
      await channel?.setName(newName);

      // Check if Discord actually changed the name (rate limit check)
      if (originalChannelName === channel?.name) {
        await interaction.editReply({
          content: "The channel name was unable to be changed due to Discord's limit. Try again in 10 minutes.",
        });
        return;
      }

      await pool.query(
        `
        UPDATE tickets
        SET 
          initial_ticket_name = COALESCE(initial_ticket_name, $1),
          appended_name = $2, 
          appended_at = NOW()
        WHERE guild_id = $3 AND channel_id = $4
        `,
        [originalChannelName, textWanted, guildId, interaction.channelId],
      );

      const embed = new EmbedBuilder()
        .setDescription(`✅ Successfully changed the ticket name to \`${newName}\``)
        .setColor(EmbedColor.SUCCESS);
      await interaction.editReply({ embeds: [embed] });
    } catch (error) {
      logger.error('Error appending to ticket name:', error);
      await interaction.editReply({
        content: '❌ Failed to change ticket name. Please try again.',
      });
    }
  }

  static async changeTicketStatus(interaction: ButtonInteraction, guildId: string, channelId: string): Promise<void> {
    // Get current ticket status
    const ticketData = await ticketService.getTicketData(guildId, channelId);
    if (!ticketData) {
      await interaction.editReply({
        content: 'Ticket not found.',
      });
      return;
    }

    // Toggle based on current status
    const result = ticketData.isClosed
      ? await ticketService.reopenTicket(guildId, channelId)
      : await ticketService.closeTicket({
          guildId,
          channelId,
          client: interaction.client,
        });

    if (!result.success) {
      await interaction.editReply({
        content: result.error || 'Failed to change ticket status.',
      });
      return;
    }

    // Handle response based on which action was taken
    if (ticketData.isClosed) {
      // Was closed, now reopened
      await interaction.editReply({
        content: '✅ Ticket has been reopened to accept new links.',
        embeds: [],
        components: [],
      });
      logger.info(`Successfully reopened ticket`);
      await ticketService.sendLog(
        interaction.client,
        guildId,
        '📫 Ticket Reopened',
        `<@${interaction.user.id}> reopened the ticket <#${channelId}> for <@${ticketData.createdBy}>.`,
      );
    } else {
      // Was open, now closed - closeTicket returns embeds
      const { embeds } = result;
      if (embeds && embeds.length > 0) {
        await interaction.editReply({
          content: '✅ Ticket closed and players auto-linked.',
          components: [],
          embeds: [],
        });
      } else {
        await interaction.editReply({
          content: '✅ Ticket has been closed.',
          embeds: [],
          components: [],
        });
      }
    }
  }

  private static async showWelcomeInfo(
    interaction: ButtonInteraction,
    guildId: string,
    ownerId: string,
  ): Promise<void> {
    const result = await pool.query(`SELECT welcome_message FROM ticket_settings WHERE guild_id = $1`, [guildId]);

    const welcomeMessage = result.rows[0]?.welcome_message;
    if (!welcomeMessage) {
      await interaction.reply({
        content: 'No welcome info configured for this server.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const formatted = welcomeMessage.replace(/{user}/g, `<@${interaction.user.id}>`);

    if (interaction.user.id === ownerId && !interaction.message.content.includes('Thank you')) {
      await interaction.update({
        content: interaction.message.content + '\nThank you!',
      });
      await interaction.followUp({ content: formatted, flags: MessageFlags.Ephemeral });
    } else {
      await interaction.reply({ content: formatted, flags: MessageFlags.Ephemeral });
    }
  }
}
