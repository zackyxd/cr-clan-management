import fs from 'fs';
import path from 'path';
import { ALL_ROUTES } from '../../src/infrastructure/handlers/routeTable.ts';
import { findRoute, type RouteKind } from '../../src/infrastructure/handlers/routes.ts';

// Table-driven checks over every interaction route the bot serves.

const describeRoute = (r: (typeof ALL_ROUTES)[number]) =>
  `${r.kind} ${r.action}${r.prefix ? '*' : ''}${r.ownerOnly ? ' (owner)' : ''}`;

it('declares a known access level on every route', () => {
  for (const route of ALL_ROUTES) {
    expect(['anyone', 'staff', 'lowerStaff', 'higherStaff']).toContain(route.access);
  }
});

it('has no duplicate routes', () => {
  const keys = ALL_ROUTES.map((r) => `${r.kind}:${r.action}:${r.prefix ? 'prefix' : 'exact'}`);
  expect(new Set(keys).size).toBe(keys.length);
});

// Review any change here: these are the interactions every server member can use.
it('lists the routes open to anyone', () => {
  expect(
    ALL_ROUTES.filter((r) => r.access === 'anyone')
      .map(describeRoute)
      .sort(),
  ).toEqual(
    [
      'button average_summary (owner)',
      'button average_weeks (owner)',
      'button memberChannel_joiningLate*',
      'button nudgeAttackingLate',
      'button nudgeReplaceMe',
      'button ticketPlayertagsOpenModal',
      'button ticket_resend_playertag_button',
      'button ticket_welcome_info',
      'modal ticketPlayertagsOpenModal',
      'select average_select (owner)',
      'select players_select',
    ].sort(),
  );
});

/** Every makeCustomId(...) call in src with a literal category and action. */
function customIdsInSource(): { file: string; kind: RouteKind; action: string; dynamic: boolean }[] {
  const KIND: Record<string, RouteKind> = { b: 'button', m: 'modal', s: 'select' };
  const found: { file: string; kind: RouteKind; action: string; dynamic: boolean }[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !full.endsWith(path.join('utils', 'customId.ts'))) {
        const source = fs.readFileSync(full, 'utf-8');
        for (const m of source.matchAll(/makeCustomId\(\s*[`'"]([bms])[`'"]\s*,\s*([`'"])(.*?)\2/g)) {
          const raw = m[3];
          const dynamic = raw.includes('${');
          found.push({
            file: full,
            kind: KIND[m[1]],
            action: dynamic ? raw.slice(0, raw.indexOf('${')) : raw,
            dynamic,
          });
        }
      }
    }
  };
  walk(path.join(process.cwd(), 'src'));
  return found;
}

it('routes every customId the bot creates', () => {
  const ids = customIdsInSource();
  expect(ids.length).toBeGreaterThan(40);

  const unrouted = ids.filter(({ kind, action, dynamic }) => {
    if (!dynamic) return !findRoute(ALL_ROUTES, kind, action);
    // A template literal: some route must accept actions that start with its static part.
    return !ALL_ROUTES.some(
      (r) => r.kind === kind && (r.prefix ? action.startsWith(r.action) : r.action.startsWith(action)),
    );
  });

  expect(unrouted.map((u) => `${path.relative(process.cwd(), u.file)}: ${u.kind} ${u.action}`)).toEqual([]);
});
