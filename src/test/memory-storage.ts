import { entriesAfter, type Storage } from '../storage/storage.js';
import { toIndexEntry } from '../storage/http.js';
import type { ClockworkRequest } from '../types/clockwork.js';

/**
 * In-memory Storage over a fixed set of requests, for unit tests.
 * Requests can be appended later with `push` to simulate new traffic.
 */
export function memoryStorage(
  initial: Array<Partial<ClockworkRequest> & { id: string; time: number }>
) {
  const requests: ClockworkRequest[] = initial.map((r) => ({
    version: 1,
    type: 'request',
    ...r,
  })) as ClockworkRequest[];

  const newestFirst = () => [...requests].sort((a, b) => b.time - a.time).map(toIndexEntry);

  const storage: Storage & {
    push(r: Partial<ClockworkRequest> & { id: string; time: number }): void;
  } = {
    find: async (id) => requests.find((r) => r.id === id) ?? null,
    findMany: async (ids) => requests.filter((r) => ids.includes(r.id)),
    latest: async () => {
      const [first] = newestFirst();
      return first ? (requests.find((r) => r.id === first.id) ?? null) : null;
    },
    list: async () => newestFirst(),
    listAfter: async (afterId, limit) => entriesAfter(newestFirst(), afterId, limit),
    push: (r) => {
      requests.push({ version: 1, type: 'request', ...r } as ClockworkRequest);
    },
  };

  return storage;
}
