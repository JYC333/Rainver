import { DedicatedLockCapacityError, tryWithDedicatedSessionAdvisoryLock, tryWithSessionBoundAdvisoryLock } from "../../db/advisoryLock.js";
import { JobDeferredError } from "./handlerRegistry.js";

const CAPACITY_RETRY_MS = 5_000;

/**
 * This process had no lock connection to give, which says nothing about the
 * work: the lock was never tried and nothing it guards has started. A Job
 * waits, as it does for a busy lock, and spends no attempt. Any other error is
 * returned unchanged.
 */
export function deferOnLockCapacity(error: unknown): unknown {
  return error instanceof DedicatedLockCapacityError
    ? new JobDeferredError("Waiting for a free lock connection", CAPACITY_RETRY_MS + Math.floor(Math.random() * CAPACITY_RETRY_MS))
    : error;
}

/**
 * The advisory locks of `db/advisoryLock.ts` for durable Job work. Handlers
 * read a thrown error as a failed effect: they compensate it, or record the
 * failure. An exhausted lock budget must therefore reach them as the deferral
 * they already let through.
 */
export const tryWithJobAdvisoryLock: typeof tryWithDedicatedSessionAdvisoryLock = (db, lockKey, fn) =>
  tryWithDedicatedSessionAdvisoryLock(db, lockKey, fn).catch(error => { throw deferOnLockCapacity(error); });

export const tryWithSessionBoundJobLock: typeof tryWithSessionBoundAdvisoryLock = (db, lockKey, fn) =>
  tryWithSessionBoundAdvisoryLock(db, lockKey, fn).catch(error => { throw deferOnLockCapacity(error); });
