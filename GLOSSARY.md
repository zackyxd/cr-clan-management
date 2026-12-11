# Glossary

Domain language for the CR Management bot. Use these names in code, commits, and reviews.

## Race tracking

- **River race**: Clash Royale's weekly clan war. It has **training days** first, then **war days**. The final week of a season is the **colosseum**.
- **War day**: one 24-hour attack window. It runs from one **war-day boundary** to the next.
- **War-day boundary**: 09:00 UTC. A war day ends and the next begins at this time. It is a fixed constant and is not read from the race's `end_time`.
- **Boat completed / past the finish line**: the clan has reached 10,000 fame on a war day. Nudges stop for that day. This doesn't apply in the colosseum, where fame keeps adding up.

- **Race refresh**: fetch a clan's current river race from the CR API and bring its `river_races` row up to date. Any caller can trigger one: the race refresh job, `/race`, `/attacks`, or a nudge. All of the API data a refresh needs is fetched before anything is written. If any fetch fails, the refresh returns `apiUnavailable` and writes nothing, so the next refresh retries.
- **War day ended (rollover)**: a refresh notices that the war day it last stored is over. That happens either because the day changed within a race or because a new race/week began. Both cases are the same event. The tracker saves a **day snapshot** for each guild tracking the clan, marks the day processed (`end_time`), and then notifies the war-day-ended handlers registered at startup:
  - the staff **day summary**
  - the custom nudge message reset

  Only war or colosseum days 1–4 can end, and each one ends at most once. Training days, and the in-between payload the API can serve after day 4, never end with a snapshot.
- **Day snapshot**: the frozen record of a finished war day for one guild: who had attacks left and the race standings. `/view-snapshot` shows it, and the day summary is built from the same data.

## Nudges

- **Nudge**: a message in a clan's nudge channel that pings the players who still have attacks left today. A nudge is **automatic** (sent by the nudge job) or **manual** (sent by staff with `/nudge`).
- **Nudge method**: how a clan's automatic nudge times are set up. The methods are:
  - `interval`: a start time plus a repeat every N hours, up to the boundary.
  - `hours_before_end`: a list of hours before the boundary, such as 18h, 6h and 2h.
  - `disabled`: no automatic nudges.
- **Nudge schedule**: the ordered list of nudge times in a war day, built from a clan's nudge method settings. It answers these questions:
  - Which nudge are we on?
  - Is a nudge due this minute?
  - Is nudge N a full ping?
  - When is the next full ping?

  It is pure and the current time is passed into it. It lives in one module.
- **Attacking late**: a player who has said they will attack late in the day. During the early nudges they are left out of the ping.
- **Full-ping nudge**: a nudge in the later half of the schedule (index > ⌈total ÷ 2⌉). It pings everyone with attacks left, including players marked attacking late. A schedule with only one nudge is always a full ping.
- **Nudge trigger**: why a nudge is being sent. It is either `automatic` (carries the schedule index that came due) or `manual` (carries the staff member who sent it).
- **Nudge result**: the outcome of a nudge send. The kinds are:
  - `sent`
  - `allDone`: everyone has attacked, so a completion message was posted.
  - `trainingDay`
  - `pastFinishLine`
  - `apiUnavailable`
  - `channelMissing`

  These are expected outcomes, not errors. Only an automatic trigger retries on `apiUnavailable`, through the nudge job's retry with backoff.
- **Nudge dedupe window**: if any nudge was sent for the clan within the last 60 minutes, the automatic nudge is skipped and staff are told.

## Background work

- **Scheduled job**: background work that runs on a cadence, either a UTC cron expression or a fixed interval. Every job is declared in `bot.ts` with `scheduleJob` (`src/infrastructure/scheduler/scheduleJob.ts`). The job owns:
  - **overlap**: a tick that fires while the previous one is still running is skipped.
  - **error isolation**: a tick that throws is logged, and the job keeps running.
  - **retry with backoff** (`ctx.retryWithBackoff`): the first attempt runs inside the tick. Later attempts run on timers that the job owns, so they don't hold the tick open and stopping the job cancels them.
- **Tick**: one run of a job. It is a plain function, so tests call it directly without timers.
- **Shutdown**: on SIGINT or SIGTERM, every job stops and pending retries are cancelled. Ticks and retry attempts that are already running get up to 10s to finish. Then the Discord client and the DB pool close.

## Clash API

- **Clash API call**: every Clash Royale API read goes through `CR_API` (`src/api/CR_API.ts`). A call returns a **Clash result**: `{ ok: true, data }` with schema-validated data, or `{ ok: false, error }`.
- **Clash API error**: why a call failed. `kind` is one of:
  - `notFound`: the tag doesn't exist.
  - `unavailable`: the API or proxy failed, even after retries.
  - `auth`: the API key was rejected.
  - `schema`: the data doesn't match what the bot expects. It is logged with the zod issues.

  The error also carries the `entity` (player or clan) and the normalized `tag`. It has no Discord types; `clashApiErrorEmbed` turns it into a user-facing embed.
- **Transport**: how `CR_API` gets raw JSON.
  - The **HTTP transport** rate-limits each attempt. It retries transient failures twice with backoff, and the backoff happens outside the limiter.
  - The **fixture transport** serves `src/api/fixtures/<endpoint>/<tag>.json`.
  - Tests always use fixtures. `CR_API_LIVE_TESTS=1` runs the live contract test.

## Interactions

- **Route**: one button, modal or select menu the bot handles. It is declared in its feature's router (`static routes`) and collected in `routeTable.ts`. A route matches the customId action exactly, or with `prefix` the longest matching prefix wins. Each route declares:
  - **access**: who may use it. It is required and is one of `anyone`, `staff` (either leadership tier), `lowerStaff` or `higherStaff`. Server admins always pass.
  - **ownerOnly** (optional): only the user named in the customId (`o=<id>`) may use it.
- **Dispatcher**: finds the route and enforces the policy before the handler runs. It checks the owner, then access, then the customId cooldown (seconds, per user and action). Handlers still acknowledge the interaction themselves (defer, update or showModal). Checks finer than a route, such as `invites_enabled` needing the higher tier, stay in the handler.
