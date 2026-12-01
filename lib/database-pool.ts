import pg from 'pg';
import {attachDatabasePool} from '@vercel/functions';
import {randomUUID} from 'node:crypto';

type PoolCounts = Pick<pg.Pool, 'totalCount' | 'idleCount' | 'waitingCount'>;
const identities = new WeakMap<object, {
  id: string; name: string; managed: boolean;
  connected: Set<object>; checkedOut: Set<object>;
}>();

/** Counts and identifiers only: no query text, client objects or connection URLs. */
export function reportDatabasePool(pool: PoolCounts, event: string, heldMs?: number, clientId?: number) {
  if (process.env.VPR_POOL_DIAGNOSTICS !== 'true') return;
  const identity = identities.get(pool);
  console.info('[vpr-pool]', JSON.stringify({
    event, poolId: identity?.id || 'unregistered', pool: identity?.name || 'unknown',
    deployment: process.env.VERCEL_DEPLOYMENT_ID || 'local',
    commit: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) || 'local',
    region: process.env.VERCEL_REGION || 'local', managed: identity?.managed || false,
    total: pool.totalCount, idle: pool.idleCount,
    nonIdle: pool.totalCount - pool.idleCount, waiting: pool.waitingCount,
    // nonIdle includes clients still authenticating, not just checked-out clients.
    connected: identity?.connected.size ?? 0,
    checkedOut: identity?.checkedOut.size ?? 0,
    connecting: Math.max(0, pool.totalCount - (identity?.connected.size ?? 0)),
    ...(heldMs === undefined ? {} : {heldMs}),
    ...(clientId === undefined ? {} : {clientId}),
  }));
}

/** Register once at construction, before Payload or Prisma acquires any clients.
 * Local dev and migration processes keep normal node-postgres lifecycle behavior.
 */
export class ManagedPool extends pg.Pool {
  constructor(options?: pg.PoolConfig) {
    super(options);
    const identity = {
      id: randomUUID(), name: options?.application_name || 'unknown', managed: false,
      connected: new Set<object>(), checkedOut: new Set<object>(),
    };
    identities.set(this, identity);
    if (process.env.VERCEL === '1' && process.env.NODE_ENV === 'production' && process.env.PAYLOAD_MIGRATING !== 'true') {
      attachDatabasePool(this);
      identity.managed = true;
    }
    if (process.env.VPR_POOL_DIAGNOSTICS === 'true') {
      const acquired = new WeakMap<object, number>();
      const clientIds = new WeakMap<object, number>();
      let nextClientId = 0;
      const identify = (client: object) => {
        if (!clientIds.has(client)) clientIds.set(client, ++nextClientId);
        return clientIds.get(client)!;
      };
      // Log after pg finishes each event's synchronous bookkeeping. No timers or
      // extra queries are added, so diagnostics do not keep the function awake.
      this.on('connect', client => {
        identity.connected.add(client);
        const clientId = identify(client);
        queueMicrotask(() => reportDatabasePool(this, 'connect', undefined, clientId));
      });
      this.on('acquire', client => {
        acquired.set(client, Date.now());
        identity.checkedOut.add(client);
        const clientId = identify(client);
        queueMicrotask(() => reportDatabasePool(this, 'acquire', undefined, clientId));
      });
      this.on('release', (_error, client) => {
        const start = acquired.get(client);
        acquired.delete(client);
        identity.checkedOut.delete(client);
        const clientId = identify(client);
        // Capture at release: a delayed diagnostic microtask must not inflate a hold.
        const heldMs = start === undefined ? undefined : Date.now() - start;
        queueMicrotask(() => reportDatabasePool(this, 'release', heldMs, clientId));
      });
      this.on('remove', client => {
        identity.connected.delete(client);
        identity.checkedOut.delete(client);
        acquired.delete(client);
        const clientId = identify(client);
        queueMicrotask(() => reportDatabasePool(this, 'remove', undefined, clientId));
      });
      reportDatabasePool(this, 'created');
    }
  }
}

// Payload officially supports supplying an instrumented node-postgres dependency.
export const managedPg = {...pg, Pool: ManagedPool};
