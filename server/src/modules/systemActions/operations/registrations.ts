import { runHostWorkOutsideOperation } from '../../../db/operationTransaction.js';
import { validateRegistration } from './registrationRules.js';
import type { OperationRegistration } from './types.js';

/** The operations one domain function registers, named without calling it. */
export interface OperationContribution<Id extends string = string> {
  readonly ids: readonly Id[];
  readonly register: () => readonly OperationRegistration[];
}

/**
 * The registrations of one executor. Given ones are validated at once; those of a
 * contribution are built and validated together when one of them is first asked for.
 * Reading all of them (`values`, `entries`, `forEach`) builds all, as `buildAll` does for the server's start.
 */
export class OperationRegistrations implements ReadonlyMap<string, OperationRegistration> {
  private readonly built = new Map<string, OperationRegistration>();
  private readonly owners = new Map<string, OperationContribution | null>();

  constructor(given: readonly OperationRegistration[], contributions: readonly OperationContribution[] = []) {
    for (const contribution of contributions) for (const id of contribution.ids) this.claim(id, contribution);
    for (const item of given) {
      this.claim(item.definition.id, null);
      validateRegistration(item);
      this.built.set(item.definition.id, item);
    }
  }

  private claim(id: string, owner: OperationContribution | null): void {
    if (this.owners.has(id)) throw new Error(`Invalid migrated operation registration: ${id} is registered twice`);
    this.owners.set(id, owner);
  }

  private build({ ids, register }: OperationContribution): void {
    // The first use may be a plugin's nested command, where taking the pool a registration keeps is refused.
    const items = runHostWorkOutsideOperation(register);
    const given = new Set(items.map(item => item.definition.id));
    if (given.size !== items.length || given.size !== ids.length || ids.some(id => !given.has(id))) {
      throw new Error(`Operation contribution declares ${ids.join(', ')} but registers ${items.map(item => item.definition.id).join(', ')}`);
    }
    for (const item of items) validateRegistration(item);
    for (const item of items) this.built.set(item.definition.id, item);
  }

  /** Every declared list is what its function gives, and every registration keeps the rules. */
  buildAll(): void {
    for (const id of this.owners.keys()) this.get(id);
  }

  get size(): number { return this.owners.size; }
  has(id: string): boolean { return this.owners.has(id); }
  get(id: string): OperationRegistration | undefined {
    const owner = this.owners.get(id);
    if (owner && !this.built.has(id)) this.build(owner);
    return this.built.get(id);
  }
  keys(): MapIterator<string> { return this.owners.keys(); }
  *entries(): MapIterator<[string, OperationRegistration]> { for (const id of this.owners.keys()) yield [id, this.get(id)!]; }
  *values(): MapIterator<OperationRegistration> { for (const [, item] of this.entries()) yield item; }
  [Symbol.iterator](): MapIterator<[string, OperationRegistration]> { return this.entries(); }
  forEach(each: (item: OperationRegistration, id: string, map: ReadonlyMap<string, OperationRegistration>) => void): void {
    for (const [id, item] of this) each(item, id, this);
  }
}
