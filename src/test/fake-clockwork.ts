import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeRequest {
  id: string;
  time: number;
  [key: string]: unknown;
}

/**
 * Minimal Clockwork HTTP API (/__clockwork) over an in-memory list (kept in
 * insertion order, which stands for store order), serving
 * /latest, /{id}, /{id}/extended, /{id}/previous/{n} and /{id}/next/{n}.
 * Set `failing` to make every call return HTTP 500.
 */
export async function startFakeClockwork(initial: FakeRequest[] = []) {
  const requests = [...initial];
  const state = { failing: false, token: undefined as string | undefined };

  // Store order, like Clockwork's file index: a request is appended when it
  // ends, so it is not necessarily ordered by its start `time`.
  const sorted = () => [...requests];

  const server: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };

    if (state.failing) return send(500, { error: 'down' });
    if (state.token && req.headers['x-clockwork-auth'] !== state.token) {
      return send(403, { message: 'Unauthorized', requires: ['password'] });
    }

    const path = (req.url ?? '').replace(/^\/__clockwork/, '');
    const all = sorted();

    // Real Clockwork answers an empty store with 200 and a `false` body.
    if (path === '/latest') return send(200, all.length ? all[all.length - 1] : false);

    const match = path.match(/^\/([^/]+)(?:\/(extended|previous|next)(?:\/(\d+))?)?$/);
    if (!match) return send(404, undefined);
    const [, rawId, action, rawCount] = match;
    const id = decodeURIComponent(rawId);
    const index = all.findIndex((r) => r.id === id);
    if (index === -1) return send(404, undefined);

    const count = Number(rawCount ?? 10);
    if (action === 'next') return send(200, all.slice(index + 1, index + 1 + count));
    if (action === 'previous')
      return send(200, all.slice(Math.max(0, index - count), index).reverse());
    return send(200, all[index]);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    state,
    push: (request: FakeRequest) => requests.push(request),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
