/**
 * Every interaction route the bot serves, and the dispatcher over them.
 * Add a feature's routes here; the route table test checks the whole list.
 */

import { MemberChannelInteractionRouter } from '../../features/member-channels/router.js';
import { ClanSettingsInteractionRouter } from '../../features/clan-settings/router.js';
import { ServerSettingsInteractionRouter } from '../../features/server-settings/router.js';
import { TicketInteractionRouter } from '../../features/tickets/router.js';
import { PlayerLinksInteractionRouter } from '../../features/player-links/router.js';
import { ClanInvitesInteractionRouter } from '../../features/clan-invites/router.js';
import { RaceTrackingInteractionRouter } from '../../features/race-tracking/router.js';
import { AveragesInteractionRouter } from '../../features/stats/averagesRouter.js';
import { createInteractionDispatcher } from './interaction-dispatcher.js';
import type { Route } from './routes.js';

export const ALL_ROUTES: readonly Route[] = [
  ...MemberChannelInteractionRouter.routes,
  ...ClanSettingsInteractionRouter.routes,
  ...ServerSettingsInteractionRouter.routes,
  ...TicketInteractionRouter.routes,
  ...PlayerLinksInteractionRouter.routes,
  ...ClanInvitesInteractionRouter.routes,
  ...RaceTrackingInteractionRouter.routes,
  ...AveragesInteractionRouter.routes,
];

export const InteractionDispatcher = createInteractionDispatcher({ routes: ALL_ROUTES });
