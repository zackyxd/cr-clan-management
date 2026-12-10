# Glossary

Domain language for the CR Management bot. Use these names in code, commits, and reviews.

## Race tracking

- **River race**: Clash Royale's weekly clan war. It has **training days** first, then **war days**. The final week of a season is the **colosseum**.
- **War day**: one 24-hour attack window. It runs from one **war-day boundary** to the next.
- **War-day boundary**: 09:00 UTC. A war day ends and the next begins at this time. It is a fixed constant and is not read from the race's `end_time`.
- **Boat completed / past the finish line**: the clan has reached 10,000 fame on a war day. Nudges stop for that day. This doesn't apply in the colosseum, where fame keeps adding up.

## Nudges

- **Nudge**: a message in a clan's nudge channel that pings the players who still have attacks left today. A nudge is **automatic** (sent by the scheduler) or **manual** (sent by staff with `/nudge`).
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

  These are expected outcomes, not errors. Only an automatic trigger retries on `apiUnavailable`.
- **Nudge dedupe window**: if any nudge was sent for the clan within the last 60 minutes, the automatic nudge is skipped and staff are told.
