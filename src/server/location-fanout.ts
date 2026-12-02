import {
  LOCATION_FANOUT_RADIUS_KM,
  cellFor,
  coveringCells,
  isValidPosition,
} from "../lib/geo-cells";
import { clampRange, withinKm } from "./privacy";

/**
 * Geo-scoped location fan-out.
 *
 * The index maps each connected socket to the geohash cell it currently sits
 * in, so a relay only visits the cells that can contain recipients. A socket
 * that has not reported a position yet is simply absent from the index — the
 * broadcaster falls back to the old full scan in that case, exactly as before.
 */

export type FanoutUser = {
  user_id: string;
  lat?: number | null;
  lng?: number | null;
  radarRange?: number | null;
  blockedUsers?: string[] | null;
  isGhostMode?: boolean | null;
};

export function hasPosition(user: FanoutUser): boolean {
  return isValidPosition(user.lat, user.lng);
}

/**
 * The single decision point for "may this recipient receive this update".
 * Mirrors the old inline checks, plus the geo radius clamp.
 */
export function shouldRelayLocation(
  sender: FanoutUser,
  recipient: FanoutUser,
): boolean {
  if (sender.isGhostMode) return false;
  if (recipient.user_id === sender.user_id) return false;
  if (!hasPosition(recipient)) return false;

  const senderBlocked = sender.blockedUsers || [];
  const recipientBlocked = recipient.blockedUsers || [];
  if (
    senderBlocked.includes(recipient.user_id) ||
    recipientBlocked.includes(sender.user_id)
  ) {
    return false;
  }

  // No sender position: keep the legacy broadcast (the subscriber still filters
  // on their own range below only when both ends have coordinates).
  if (!hasPosition(sender)) return true;

  const range = Math.min(
    clampRange(recipient.radarRange),
    LOCATION_FANOUT_RADIUS_KM,
  );

  return withinKm(
    recipient.lat as number,
    recipient.lng as number,
    sender.lat as number,
    sender.lng as number,
    range,
  );
}

export class LocationIndex<T = object> {
  private cellByTarget = new Map<T, string>();
  private targetsByCell = new Map<string, Set<T>>();

  /** (Re)bucket a target; a target with no valid position is unindexed. */
  index(target: T, lat?: number | null, lng?: number | null): void {
    this.remove(target);
    if (!isValidPosition(lat, lng)) return;

    const cell = cellFor(lat as number, lng as number);
    const bucket = this.targetsByCell.get(cell);
    if (bucket) bucket.add(target);
    else this.targetsByCell.set(cell, new Set([target]));
    this.cellByTarget.set(target, cell);
  }

  remove(target: T): void {
    const cell = this.cellByTarget.get(target);
    if (!cell) return;
    this.cellByTarget.delete(target);
    const bucket = this.targetsByCell.get(cell);
    if (!bucket) return;
    bucket.delete(target);
    if (bucket.size === 0) this.targetsByCell.delete(cell);
  }

  cellOf(target: T): string | undefined {
    return this.cellByTarget.get(target);
  }

  get size(): number {
    return this.cellByTarget.size;
  }

  /**
   * Targets in the cells covering `radiusKm` around a point. `null` means the
   * point has no valid position, so the caller must fall back to a full scan.
   */
  nearby(
    lat?: number | null,
    lng?: number | null,
    radiusKm: number = LOCATION_FANOUT_RADIUS_KM,
  ): Set<T> | null {
    if (!isValidPosition(lat, lng)) return null;

    const result = new Set<T>();
    for (const cell of coveringCells(lat as number, lng as number, radiusKm)) {
      const bucket = this.targetsByCell.get(cell);
      if (bucket) bucket.forEach((target) => result.add(target));
    }
    return result;
  }
}
