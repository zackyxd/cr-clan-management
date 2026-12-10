import { AxiosError, AxiosHeaders } from 'axios';
import { createHttpTransport } from '../../src/api/httpTransport.ts';

/** An axios-style error with an HTTP status, or none for a network failure. */
function httpError(status?: number) {
  const response = status
    ? { status, statusText: '', headers: {}, config: { headers: new AxiosHeaders() }, data: {} }
    : undefined;
  return new AxiosError('request failed', status ? undefined : 'ECONNRESET', undefined, undefined, response);
}

/** A transport whose requests fail/succeed in the given order; records requested paths and sleeps. */
function transportWith(outcomes: Array<number | 'network' | object>) {
  const paths: string[] = [];
  const sleeps: number[] = [];
  const transport = createHttpTransport({
    request: async (path) => {
      paths.push(path);
      const next = outcomes.shift();
      if (typeof next === 'number') throw httpError(next);
      if (next === 'network') throw httpError();
      return next;
    },
    retryDelaysMs: [10, 30],
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { transport, paths, sleeps };
}

describe('httpTransport', () => {
  it('requests the endpoint path with the tag encoded', async () => {
    const { transport, paths } = transportWith([{ ok: 1 }]);
    expect(await transport.get('getCurrentRiverRace', '#ABC')).toEqual({ ok: true, data: { ok: 1 } });
    expect(paths).toEqual(['clans/%23ABC/currentriverrace']);
  });

  it.each([
    [404, 'notFound'],
    [400, 'notFound'],
    [403, 'auth'],
  ])('does not retry HTTP %i (%s)', async (status, kind) => {
    const { transport, paths } = transportWith([status]);
    expect(await transport.get('getPlayer', '#ABC')).toMatchObject({ ok: false, kind });
    expect(paths).toHaveLength(1);
  });

  it.each([[503], [500], [429], ['network' as const]])('retries %s with backoff, then succeeds', async (failure) => {
    const { transport, paths, sleeps } = transportWith([failure, failure, { ok: 1 }]);
    expect(await transport.get('getClan', '#ABC')).toEqual({ ok: true, data: { ok: 1 } });
    expect(paths).toHaveLength(3);
    expect(sleeps).toEqual([10, 30]);
  });

  it('reports unavailable once every retry failed', async () => {
    const { transport, paths } = transportWith([503, 503, 503, { ok: 1 }]);
    expect(await transport.get('getClan', '#ABC')).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(paths).toHaveLength(3);
  });

  it('treats an empty body as transient', async () => {
    const { transport, paths } = transportWith(['' as unknown as object, { ok: 1 }]);
    expect(await transport.get('getClan', '#ABC')).toEqual({ ok: true, data: { ok: 1 } });
    expect(paths).toHaveLength(2);
  });
});
