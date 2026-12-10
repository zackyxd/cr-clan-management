/**
 * Interaction routes
 *
 * Every button, modal and select menu the bot handles is declared as a route. The dispatcher finds the
 * route for an interaction's customId action and enforces its policy before calling the handler:
 * - access: who may use it (required, no default)
 * - ownerOnly: only the user whose id is in the customId (`o=<id>`) may use it
 * - the customId's cooldown (seconds), per user and action
 *
 * Handlers still acknowledge (defer/update/showModal) themselves.
 */

import type { ButtonInteraction, ModalSubmitInteraction, StringSelectMenuInteraction } from 'discord.js';
import type { ParsedCustomId } from '../../types/ParsedCustomId.js';

/** `staff` is either leadership tier; `lowerStaff`/`higherStaff` need that tier's role. Admins always pass. */
export type RouteAccess = 'anyone' | 'staff' | 'lowerStaff' | 'higherStaff';

export type RouteKind = 'button' | 'modal' | 'select';

interface RouteOptions {
  /** Match any action that starts with `action` (the longest matching prefix wins). Default: exact match. */
  prefix?: boolean;
  ownerOnly?: boolean;
}

interface RouteBase extends RouteOptions {
  action: string;
  access: RouteAccess;
}

export type ButtonRoute = RouteBase & {
  kind: 'button';
  handler: (interaction: ButtonInteraction, parsed: ParsedCustomId) => Promise<unknown>;
};
export type ModalRoute = RouteBase & {
  kind: 'modal';
  handler: (interaction: ModalSubmitInteraction, parsed: ParsedCustomId) => Promise<unknown>;
};
export type SelectRoute = RouteBase & {
  kind: 'select';
  handler: (interaction: StringSelectMenuInteraction, parsed: ParsedCustomId) => Promise<unknown>;
};

export type Route = ButtonRoute | ModalRoute | SelectRoute;

export const button = (
  action: string,
  access: RouteAccess,
  handler: ButtonRoute['handler'],
  opts: RouteOptions = {},
): ButtonRoute => ({ kind: 'button', action, access, handler, ...opts });

export const modal = (
  action: string,
  access: RouteAccess,
  handler: ModalRoute['handler'],
  opts: RouteOptions = {},
): ModalRoute => ({ kind: 'modal', action, access, handler, ...opts });

export const select = (
  action: string,
  access: RouteAccess,
  handler: SelectRoute['handler'],
  opts: RouteOptions = {},
): SelectRoute => ({ kind: 'select', action, access, handler, ...opts });

/** The route for an action: an exact match first, otherwise the longest matching prefix route. */
export function findRoute<K extends RouteKind>(
  routes: readonly Route[],
  kind: K,
  action: string,
): Extract<Route, { kind: K }> | undefined {
  const ofKind = routes.filter((r): r is Extract<Route, { kind: K }> => r.kind === kind);
  const exact = ofKind.find((r) => !r.prefix && r.action === action);
  if (exact) return exact;
  return ofKind
    .filter((r) => r.prefix && action.startsWith(r.action))
    .sort((a, b) => b.action.length - a.action.length)[0];
}
