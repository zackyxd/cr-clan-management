import { jest } from '@jest/globals';
import { EmbedBuilder, type Interaction } from 'discord.js';
import {
  createInteractionDispatcher,
  type AccessCheck,
} from '../../src/infrastructure/handlers/interaction-dispatcher.ts';
import { button, modal, select, type Route } from '../../src/infrastructure/handlers/routes.ts';
import { makeCustomId } from '../../src/utils/customId.ts';

// Fake interactions: just enough of discord.js for the dispatcher.
type Kind = 'button' | 'modal' | 'select';
function fakeInteraction(kind: Kind, customId: string, userId = 'user-1') {
  const replies: unknown[] = [];
  const interaction = {
    customId,
    user: { id: userId },
    replied: false,
    deferred: false,
    isButton: () => kind === 'button',
    isModalSubmit: () => kind === 'modal',
    isStringSelectMenu: () => kind === 'select',
    isRepliable: () => true,
    reply: jest.fn(async (payload: unknown) => {
      replies.push(payload);
      interaction.replied = true;
    }),
  };
  return { interaction: interaction as unknown as Interaction, replies };
}

const DENIED = new EmbedBuilder().setDescription('no perms');

function setup(routes: Route[], { staff = true } = {}) {
  const checkAccess = jest.fn<AccessCheck>(async () => (staff ? null : DENIED));
  const dispatcher = createInteractionDispatcher({ routes, checkAccess });
  return { dispatcher, checkAccess };
}

const handled = () => jest.fn(async () => {});

describe('route matching', () => {
  it('prefers an exact route over a prefix route', async () => {
    const exact = handled();
    const prefix = handled();
    const { dispatcher } = setup([
      button('memberChannel_', 'anyone', prefix, { prefix: true }),
      button('memberChannel_create', 'anyone', exact),
    ]);

    await dispatcher.dispatch(fakeInteraction('button', makeCustomId('b', 'memberChannel_create', 'g')).interaction);

    expect(exact).toHaveBeenCalledTimes(1);
    expect(prefix).not.toHaveBeenCalled();
  });

  it('picks the longest matching prefix', async () => {
    const short = handled();
    const long = handled();
    const { dispatcher } = setup([
      button('memberChannel_', 'anyone', short, { prefix: true }),
      button('memberChannel_confirm_', 'anyone', long, { prefix: true }),
    ]);

    await dispatcher.dispatch(
      fakeInteraction('button', makeCustomId('b', 'memberChannel_confirm_abc', 'g')).interaction,
    );

    expect(long).toHaveBeenCalledTimes(1);
    expect(short).not.toHaveBeenCalled();
  });

  it('does not match an exact route by prefix or substring', async () => {
    const handler = handled();
    const { dispatcher } = setup([button('link', 'anyone', handler)]);
    const { interaction, replies } = fakeInteraction('button', makeCustomId('b', 'clanSettings_link_x', 'g'));

    await dispatcher.dispatch(interaction);

    expect(handler).not.toHaveBeenCalled();
    expect(replies).toEqual([expect.objectContaining({ content: expect.stringContaining('not yet implemented') })]);
  });

  it('only matches routes of the interaction kind', async () => {
    const onButton = handled();
    const onModal = handled();
    const { dispatcher } = setup([button('x', 'anyone', onButton), modal('x', 'anyone', onModal)]);

    await dispatcher.dispatch(fakeInteraction('modal', makeCustomId('m', 'x', 'g')).interaction);

    expect(onModal).toHaveBeenCalledTimes(1);
    expect(onButton).not.toHaveBeenCalled();
  });

  it('rejects a customId whose category does not match the interaction', async () => {
    const handler = handled();
    const { dispatcher } = setup([select('x', 'anyone', handler)]);
    const { interaction, replies } = fakeInteraction('select', makeCustomId('b', 'x', 'g'));

    await dispatcher.dispatch(interaction);

    expect(handler).not.toHaveBeenCalled();
    expect(replies).toEqual([expect.objectContaining({ content: 'Invalid interaction type for select menus.' })]);
  });
});

describe('access', () => {
  it('does not check access for anyone routes', async () => {
    const handler = handled();
    const { dispatcher, checkAccess } = setup([button('x', 'anyone', handler)], { staff: false });

    await dispatcher.dispatch(fakeInteraction('button', makeCustomId('b', 'x', 'g')).interaction);

    expect(checkAccess).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('blocks a staff route for a non-staff user and tells them why', async () => {
    const handler = handled();
    const { dispatcher, checkAccess } = setup([button('x', 'higherStaff', handler)], { staff: false });
    const { interaction, replies } = fakeInteraction('button', makeCustomId('b', 'x', 'g'));

    await dispatcher.dispatch(interaction);

    expect(checkAccess).toHaveBeenCalledWith(interaction, 'higherStaff', 'button');
    expect(handler).not.toHaveBeenCalled();
    expect(replies).toEqual([expect.objectContaining({ embeds: [DENIED] })]);
  });

  it('runs a staff route for staff', async () => {
    const handler = handled();
    const { dispatcher } = setup([modal('x', 'staff', handler)]);

    await dispatcher.dispatch(fakeInteraction('modal', makeCustomId('m', 'x', 'g')).interaction);

    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('ownerOnly', () => {
  const route = (handler: ReturnType<typeof handled>) => button('x', 'anyone', handler, { ownerOnly: true });

  it('blocks anyone but the owner in the customId', async () => {
    const handler = handled();
    const { dispatcher } = setup([route(handler)]);
    const { interaction, replies } = fakeInteraction(
      'button',
      makeCustomId('b', 'x', 'g', { ownerId: 'owner' }),
      'other',
    );

    await dispatcher.dispatch(interaction);

    expect(handler).not.toHaveBeenCalled();
    expect(replies).toHaveLength(1);
  });

  it('lets the owner through', async () => {
    const handler = handled();
    const { dispatcher } = setup([route(handler)]);

    await dispatcher.dispatch(
      fakeInteraction('button', makeCustomId('b', 'x', 'g', { ownerId: 'owner' }), 'owner').interaction,
    );

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('checks the owner before access, so non-owners never reach the access check', async () => {
    const { dispatcher, checkAccess } = setup([button('x', 'staff', handled(), { ownerOnly: true })]);

    await dispatcher.dispatch(
      fakeInteraction('button', makeCustomId('b', 'x', 'g', { ownerId: 'owner' }), 'other').interaction,
    );

    expect(checkAccess).not.toHaveBeenCalled();
  });
});

describe('cooldown', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('rejects a repeat within the customId cooldown, per user', async () => {
    const handler = handled();
    const { dispatcher } = setup([button('x', 'anyone', handler)]);
    const id = makeCustomId('b', 'x', 'g', { cooldown: 2 });

    await dispatcher.dispatch(fakeInteraction('button', id, 'a').interaction);
    const second = fakeInteraction('button', id, 'a');
    await dispatcher.dispatch(second.interaction);
    await dispatcher.dispatch(fakeInteraction('button', id, 'b').interaction); // another user is unaffected

    expect(handler).toHaveBeenCalledTimes(2);
    expect(second.replies).toEqual([expect.objectContaining({ content: expect.stringContaining('cooldown') })]);

    jest.advanceTimersByTime(2000);
    await dispatcher.dispatch(fakeInteraction('button', id, 'a').interaction);
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('does not start a cooldown for a click that was denied access', async () => {
    const handler = handled();
    const checkAccess = jest.fn<AccessCheck>().mockResolvedValueOnce(DENIED).mockResolvedValue(null);
    const dispatcher = createInteractionDispatcher({ routes: [button('x', 'staff', handler)], checkAccess });
    const id = makeCustomId('b', 'x', 'g', { cooldown: 5 });

    await dispatcher.dispatch(fakeInteraction('button', id).interaction); // denied
    await dispatcher.dispatch(fakeInteraction('button', id).interaction); // allowed, not on cooldown

    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('has no cooldown when the customId sets none', async () => {
    const handler = handled();
    const { dispatcher } = setup([button('x', 'anyone', handler)]);
    const id = makeCustomId('b', 'x', 'g');

    await dispatcher.dispatch(fakeInteraction('button', id).interaction);
    await dispatcher.dispatch(fakeInteraction('button', id).interaction);

    expect(handler).toHaveBeenCalledTimes(2);
  });
});

describe('errors', () => {
  it('replies with a generic error when a handler throws before replying', async () => {
    const { dispatcher } = setup([
      button('x', 'anyone', async () => {
        throw new Error('boom');
      }),
    ]);
    const { interaction, replies } = fakeInteraction('button', makeCustomId('b', 'x', 'g'));

    await dispatcher.dispatch(interaction);

    expect(replies).toEqual([expect.objectContaining({ content: expect.stringContaining('unexpected error') })]);
  });
});
