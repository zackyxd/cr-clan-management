/**
 * Central Interaction Dispatcher
 *
 * Routes buttons, modals and select menus to the route declared for their customId action (see routes.ts)
 * and enforces the route's policy once, before the handler runs: owner, access, then cooldown.
 */

import {
  Interaction,
  ButtonInteraction,
  ModalSubmitInteraction,
  StringSelectMenuInteraction,
  MessageFlags,
  EmbedBuilder,
} from 'discord.js';
import { parseCustomId, type CustomIdType } from '../../utils/customId.js';
import type { ParsedCustomId } from '../../types/ParsedCustomId.js';
import { staffAccessDenial } from '../../utils/checkPermissions.js';
import logger from '../../logger.js';
import { findRoute, type Route, type RouteAccess, type RouteKind } from './routes.js';

type RoutedInteraction = ButtonInteraction | ModalSubmitInteraction | StringSelectMenuInteraction;

/** Null when allowed, otherwise the embed to show the user. */
export type AccessCheck = (
  interaction: RoutedInteraction,
  access: Exclude<RouteAccess, 'anyone'>,
  kind: RouteKind,
) => Promise<EmbedBuilder | null>;

const STAFF_LEVEL = { staff: 'either', lowerStaff: 'lower', higherStaff: 'higher' } as const;
const PERM_ITEM = { button: 'button', modal: 'modal', select: 'select menu' } as const;

const staffAccess: AccessCheck = (interaction, access, kind) =>
  staffAccessDenial(interaction, STAFF_LEVEL[access], PERM_ITEM[kind]);

const CATEGORY: Record<RouteKind, CustomIdType> = { button: 'b', modal: 'm', select: 's' };
const KIND_LABEL: Record<RouteKind, string> = { button: 'buttons', modal: 'modals', select: 'select menus' };

export interface DispatcherOptions {
  routes: readonly Route[];
  checkAccess?: AccessCheck;
}

export function createInteractionDispatcher({ routes, checkAccess = staffAccess }: DispatcherOptions) {
  /** `${userId}:${guildId}:${action}` while that user's cooldown on the action runs. */
  const cooldowns = new Set<string>();

  const replyEphemeral = (interaction: RoutedInteraction, content: string) =>
    interaction.reply({ content, flags: MessageFlags.Ephemeral });

  async function route(interaction: RoutedInteraction, kind: RouteKind): Promise<void> {
    const parsed: ParsedCustomId = parseCustomId(interaction.customId);

    if (parsed.category !== CATEGORY[kind]) {
      await replyEphemeral(interaction, `Invalid interaction type for ${KIND_LABEL[kind]}.`);
      return;
    }

    const found = findRoute(routes, kind, parsed.action);
    if (!found) {
      logger.warn(`No route for ${kind} action: ${parsed.action}`);
      await replyEphemeral(interaction, `This feature is not yet implemented for ${KIND_LABEL[kind]}.`);
      return;
    }

    if (found.ownerOnly && parsed.ownerId && parsed.ownerId !== interaction.user.id) {
      await replyEphemeral(interaction, 'Only the person who ran this command can use this.');
      return;
    }

    if (found.access !== 'anyone') {
      const denial = await checkAccess(interaction, found.access, kind);
      if (denial) {
        await interaction.reply({ embeds: [denial], flags: MessageFlags.Ephemeral });
        return;
      }
    }

    if (parsed.cooldown > 0) {
      const key = `${interaction.user.id}:${parsed.guildId}:${parsed.action}`;
      if (cooldowns.has(key)) {
        await replyEphemeral(interaction, '⏳ You are on cooldown for this action. Please wait a moment.');
        return;
      }
      cooldowns.add(key);
      setTimeout(() => cooldowns.delete(key), parsed.cooldown * 1000).unref();
    }

    // The route matched on `kind`, so its handler takes this interaction type.
    await (found.handler as (i: RoutedInteraction, p: ParsedCustomId) => Promise<unknown>)(interaction, parsed);
  }

  return {
    async dispatch(interaction: Interaction): Promise<void> {
      try {
        if (interaction.isButton()) await route(interaction, 'button');
        else if (interaction.isModalSubmit()) await route(interaction, 'modal');
        else if (interaction.isStringSelectMenu()) await route(interaction, 'select');
      } catch (error) {
        if ((error as { code?: number }).code === 10062) {
          logger.warn('[InteractionDispatcher] Stale interaction (10062) — token already expired, ignoring.');
          return;
        }

        logger.error('Error in interaction dispatcher:', error);

        try {
          if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
            await interaction.reply({
              content: 'An unexpected error occurred while processing your interaction.',
              flags: MessageFlags.Ephemeral,
            });
          }
        } catch (replyError) {
          logger.error('Failed to send error message to user:', replyError);
        }
      }
    },
  };
}
