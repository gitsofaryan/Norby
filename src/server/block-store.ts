/**
 * Server-owned block relationships.
 *
 * Blocks are stored as two Redis sets per user so either direction can be
 * checked without trusting a client payload:
 *   norby:blocks:{blocker}      -> users the blocker hid
 *   norby:blocked_by:{blocked}  -> users who hid this person
 *
 * The union of both sets is the symmetric list used by the viewer filter. The
 * same shape is kept in memory for single-instance/dev mode and as a fallback
 * when Redis is temporarily unavailable.
 */

export type BlockRedis = {
  sAdd(key: string, members: string | string[]): Promise<number>;
  sRem(key: string, members: string | string[]): Promise<number>;
  sMembers(key: string): Promise<string[]>;
  sUnion(keys: string[]): Promise<string[]>;
  sIsMember(key: string, member: string): Promise<number>;
};

export function outgoingBlockKey(userId: string): string {
  return `norby:blocks:${userId}`;
}

export function incomingBlockKey(userId: string): string {
  return `norby:blocked_by:${userId}`;
}

export class BlockStore {
  private readonly local = new Map<string, Set<string>>();

  constructor(private readonly redis: () => BlockRedis | null) {}

  /** Symmetric block list for `userId`, newest source of truth first. */
  async list(userId: string): Promise<string[]> {
    const client = this.redis();
    if (!client) return this.localList(userId);

    try {
      const ids = await client.sUnion([
        outgoingBlockKey(userId),
        incomingBlockKey(userId),
      ]);
      this.local.set(userId, new Set(ids));
      return ids;
    } catch {
      // Keep enforcing the last known state on this instance rather than
      // silently opening the filter when Redis has a transient failure.
      return this.localList(userId);
    }
  }

  /** True when either side has blocked the other. */
  async isBlocked(a: string, b: string): Promise<boolean> {
    if (!a || !b || a === b) return false;

    const client = this.redis();
    if (!client) return this.localBlocked(a, b);

    try {
      const [aBlocksB, bBlocksA] = await Promise.all([
        client.sIsMember(outgoingBlockKey(a), b),
        client.sIsMember(outgoingBlockKey(b), a),
      ]);
      return aBlocksB > 0 || bBlocksA > 0;
    } catch {
      return this.localBlocked(a, b);
    }
  }

  /** Add one direction (and its reverse index) without removing anything. */
  async block(blocker: string, target: string): Promise<void> {
    if (!blocker || !target || blocker === target) return;
    this.cacheAdd(blocker, target);

    const client = this.redis();
    if (!client) return;

    try {
      await Promise.all([
        client.sAdd(outgoingBlockKey(blocker), target),
        client.sAdd(incomingBlockKey(target), blocker),
      ]);
    } catch {
      // The local cache still protects this process. A later sync/block write
      // retries the durable Redis update.
    }
  }

  /** Remove the relationship in both directions. */
  async unblock(blocker: string, target: string): Promise<void> {
    if (!blocker || !target) return;
    this.cacheRemove(blocker, target);

    const client = this.redis();
    if (!client) return;

    try {
      await Promise.all([
        client.sRem(outgoingBlockKey(blocker), target),
        client.sRem(incomingBlockKey(target), blocker),
      ]);
    } catch {
      // See block(): keep the local view consistent and retry on the next write.
    }
  }

  /**
   * Additive sync used when a client presents its locally persisted blocks
   * after connecting. It can only add relationships owned by `userId`; removing
   * one requires an explicit unblock so a stale client cannot erase a block
   * made from another device.
   */
  async sync(userId: string, targets: string[]): Promise<void> {
    const unique = Array.from(
      new Set(
        targets.filter(
          (target) => target && target !== userId && typeof target === "string",
        ),
      ),
    );
    if (unique.length === 0) return;

    for (const target of unique) this.cacheAdd(userId, target);

    const client = this.redis();
    if (!client) return;

    try {
      await client.sAdd(outgoingBlockKey(userId), unique);
      await Promise.all(
        unique.map((target) =>
          client.sAdd(incomingBlockKey(target), userId),
        ),
      );
    } catch {
      // Local cache remains authoritative for this process.
    }
  }

  /** Test/dev helper; never called in production request paths. */
  clear(): void {
    this.local.clear();
  }

  private localList(userId: string): string[] {
    return Array.from(this.local.get(userId) || []);
  }

  private localBlocked(a: string, b: string): boolean {
    return (
      Boolean(this.local.get(a)?.has(b)) || Boolean(this.local.get(b)?.has(a))
    );
  }

  private cacheAdd(a: string, b: string): void {
    this.addToLocal(a, b);
    this.addToLocal(b, a);
  }

  private cacheRemove(a: string, b: string): void {
    this.local.get(a)?.delete(b);
    this.local.get(b)?.delete(a);
  }

  private addToLocal(userId: string, target: string): void {
    const set = this.local.get(userId) || new Set<string>();
    set.add(target);
    this.local.set(userId, set);
  }
}
