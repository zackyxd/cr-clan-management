/**
 * Clash API transport port.
 *
 * A transport fetches raw JSON for one endpoint and tag, and classifies failures. Schema validation
 * and the typed API surface live in CR_API.ts, so every transport (HTTP, fixtures) is validated the
 * same way.
 */

export type ClashEndpoint = 'getPlayer' | 'getBattleLog' | 'getClan' | 'getCurrentRiverRace' | 'getRiverRaceLog';

/** Failures a transport can report. Schema failures are found later, by CR_API. */
export type TransportErrorKind = 'notFound' | 'unavailable' | 'auth';

export type TransportResult = { ok: true; data: unknown } | { ok: false; kind: TransportErrorKind; reason: string };

export interface ClashTransport {
  /** `tag` is already normalized (e.g. "#ABC123"). */
  get(endpoint: ClashEndpoint, tag: string): Promise<TransportResult>;
}
