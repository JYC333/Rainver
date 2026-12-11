import type { Queryable } from "@rainver/protocol";
import { AccountNotFoundError, FinanceRuleError } from "./errors.js";
import type { LedgerLoadResult } from "../beancount/entries.js";
import { financeLedgerEngine, postingEntryFromRow } from "../beancount/engine.js";
import { transactionBalanceErrors } from "../beancount/validation.js";
import { rootTypeForAccountName } from "./accountName.js";
import { Amount, assertCommoditySymbol } from "./amount.js";
import { parseBooking } from "./booking.js";
import { parseDecimal } from "./decimal.js";
import { financeDirectiveRepository } from "./directiveRepository.js";
import {
  applyImportEntryMapping,
  decideImportEntryReview,
  exportBeancountFromDb,
  getImportBatch,
  importBeancountToDb,
  listImportBatches,
  retryImportBatch,
  type ExportBeancountResult,
  type ImportBatchResult,
  type ImportBeancountInput,
  type ImportReviewDecision,
} from "./importExportService.js";
import type {
  AccountVisibility,
  BalanceScope,
  CommodityType,
  DirectiveStatus,
  DirectiveType,
  FinanceAccountRow,
  FinanceBalancePosition,
  FinanceBookRow,
  FinanceCommodityRow,
  FinanceDirectiveRow,
  FinancePostingRow,
  FinanceValidationError,
} from "./directives.js";
import {
  financeLedgerRepository,
  type CreateCommodityRecord,
  type InsertPostingRecord,
  isSequenceConflict,
} from "./repository.js";
import { Inventory } from "./inventory.js";
import { Position } from "./position.js";
import { attempt, withLockedBook } from "./transaction.js";

export interface CreateFinanceBookInput {
  name: string;
  baseCurrency: string;
  operatingCurrency?: string;
  metadata?: Record<string, unknown>;
}

export interface OpenAccountInput {
  name: string;
  /** Human-facing label (any language); `name` stays the Beancount identifier. */
  displayName?: string | null;
  openedAt: string;
  parentAccountId?: string | null;
  commodityConstraints?: string[] | null;
  bookingMethod?: string | null;
  accountRole?: string | null;
  /** Preselected posting commodity for this account; falls back to the book operating currency. */
  defaultCommodity?: string | null;
  /** Null/absent = jointly owned by the space. */
  ownerUserId?: string | null;
  /** Only personal accounts may be private. */
  visibility?: AccountVisibility;
  metadata?: Record<string, unknown>;
}

export interface CreateCommodityInput {
  symbol: string;
  commodityType?: CommodityType;
  name?: string | null;
  precision?: number | null;
  displayPrecision?: number | null;
  metadata?: Record<string, unknown>;
}

export interface CreateDirectiveDraftInput {
  directiveType: DirectiveType;
  date: string;
  sequence?: number;
  status?: DirectiveStatus;
  metadata?: Record<string, unknown>;
}

export interface TransactionPostingInput {
  accountId: string;
  amount?: {
    number: string;
    commoditySymbol: string;
  } | null;
  flag?: string | null;
  metadata?: Record<string, unknown>;
}

export interface CreateTransactionDraftInput {
  date: string;
  sequence?: number;
  flag?: string;
  payee?: string | null;
  narration?: string | null;
  externalId?: string | null;
  importHash?: string | null;
  tags?: string[];
  links?: string[];
  postings: TransactionPostingInput[];
  metadata?: Record<string, unknown>;
}

export interface ValidateBookResult {
  errors: FinanceValidationError[];
}

export class FinanceLedgerService {
  constructor(private readonly repository = financeLedgerRepository) {}

  async createFinanceBook(
    db: Queryable,
    spaceId: string,
    userId: string,
    input: CreateFinanceBookInput,
  ): Promise<FinanceBookRow> {
    assertCommoditySymbol(input.baseCurrency);
    assertCommoditySymbol(input.operatingCurrency ?? input.baseCurrency);
    return this.repository.createBook(db, {
      spaceId,
      name: input.name.trim(),
      baseCurrency: input.baseCurrency,
      operatingCurrency: input.operatingCurrency ?? input.baseCurrency,
      createdByUserId: userId,
      metadata: input.metadata,
    });
  }

  listFinanceBooks(db: Queryable, spaceId: string): Promise<FinanceBookRow[]> {
    return this.repository.listBooks(db, spaceId);
  }

  createLedgerOption(
    db: Queryable,
    spaceId: string,
    bookId: string,
    input: { name: string; value: Record<string, unknown>; source?: string },
  ): Promise<void> {
    return this.repository.createLedgerOption(db, {
      spaceId,
      bookId,
      name: input.name,
      value: input.value,
      source: input.source,
    });
  }

  async createCommodity(
    db: Queryable,
    spaceId: string,
    bookId: string,
    input: CreateCommodityInput,
  ): Promise<FinanceCommodityRow> {
    assertCommoditySymbol(input.symbol);
    const record: CreateCommodityRecord = {
      spaceId,
      bookId,
      symbol: input.symbol,
      commodityType: input.commodityType ?? "custom",
      name: input.name,
      precision: input.precision,
      displayPrecision: input.displayPrecision,
      metadata: input.metadata,
    };
    return this.repository.createCommodity(db, record);
  }

  async openAccount(
    db: Queryable,
    spaceId: string,
    bookId: string,
    input: OpenAccountInput,
  ): Promise<FinanceAccountRow> {
    const rootType = rootTypeForAccountName(input.name);
    const bookingMethod = parseBooking(input.bookingMethod);
    if (input.visibility === "private" && !input.ownerUserId) {
      throw new Error("Only personal accounts can be private");
    }
    if (input.defaultCommodity) {
      assertCommoditySymbol(input.defaultCommodity);
      if (
        input.commodityConstraints &&
        !input.commodityConstraints.includes(input.defaultCommodity)
      ) {
        throw new Error("Default commodity must be one of the account's allowed currencies");
      }
    }
    return this.repository.openAccount(db, {
      spaceId,
      bookId,
      name: input.name,
      displayName: input.displayName,
      rootType,
      parentAccountId: input.parentAccountId,
      commodityConstraints: input.commodityConstraints,
      openedAt: input.openedAt,
      bookingMethod,
      accountRole: input.accountRole,
      defaultCommodity: input.defaultCommodity,
      ownerUserId: input.ownerUserId,
      visibility: input.visibility,
      metadata: input.metadata,
    });
  }

  /** Only the owner of a personal account may change its visibility. */
  /**
   * One answer for every account this person may not change: not found.
   * Do not distinguish missing, shared, and not-owner. That tells a stranger
   * the id exists and whether it is personal.
   */
  async setAccountVisibility(
    db: Queryable,
    spaceId: string,
    bookId: string,
    accountId: string,
    userId: string,
    visibility: AccountVisibility,
  ): Promise<FinanceAccountRow> {
    return withLockedBook(db, spaceId, bookId, async tx => {
      const account = await this.repository.findAccountForViewer(
        tx, spaceId, bookId, accountId, userId, { writable: true },
      );
      if (!account?.owner_user_id) throw new AccountNotFoundError();
      return this.repository.updateAccountVisibility(tx, spaceId, bookId, accountId, visibility);
    });
  }

  async closeAccount(
    db: Queryable,
    spaceId: string,
    bookId: string,
    accountId: string,
    date: string,
    viewerUserId: string,
  ): Promise<FinanceAccountRow> {
    return withLockedBook(db, spaceId, bookId, (tx) =>
      this.closeAccountLocked(tx, spaceId, bookId, accountId, date, viewerUserId));
  }

  private async closeAccountLocked(
    db: Queryable, spaceId: string, bookId: string, accountId: string, date: string, viewerUserId: string,
  ): Promise<FinanceAccountRow> {
    // Refused where the ledger's own validator would call the result invalid:
    // closed before it opened, closed twice, or closed under later entries.
    const account = await this.repository.findAccountForViewer(
      db, spaceId, bookId, accountId, viewerUserId, { writable: true },
    );
    if (!account) throw new AccountNotFoundError();
    if (account.closed_at) {
      throw new FinanceRuleError(`Account is already closed: ${account.name}`);
    }
    if (date < account.opened_at) {
      throw new FinanceRuleError(`Close date ${date} is before ${account.name} opened`);
    }
    if (await this.repository.hasPostedEntriesAfter(db, spaceId, bookId, accountId, date)) {
      throw new FinanceRuleError(`${account.name} has posted entries after ${date}`);
    }
    return this.repository.closeAccount(db, spaceId, bookId, accountId, date, viewerUserId);
  }

  async createDirectiveDraft(
    db: Queryable,
    spaceId: string,
    bookId: string,
    userId: string,
    input: CreateDirectiveDraftInput,
  ): Promise<FinanceDirectiveRow> {
    const insert = (sequence: number) =>
      this.repository.insertDirective(db, {
        spaceId,
        bookId,
        directiveType: input.directiveType,
        date: input.date,
        sequence,
        status: input.status ?? "draft",
        createdByUserId: userId,
        metadata: input.metadata,
      });

    if (input.sequence !== undefined) return insert(input.sequence);

    // MAX+1 allocation races with concurrent inserts on the same book/date;
    // the unique constraint rejects the loser, so retry with a fresh sequence.
    let lastConflict: unknown;
    for (let round = 0; round < 10; round += 1) {
      const sequence = await this.repository.nextSequence(db, spaceId, bookId, input.date);
      try {
        // Under a savepoint inside a transaction: the conflict aborts the
        // statement, and the retry must not find the transaction aborted.
        return await attempt(db, () => insert(sequence));
      } catch (err) {
        if (!isSequenceConflict(err)) throw err;
        lastConflict = err;
      }
    }
    throw new Error("Could not allocate a directive sequence, please retry", {
      cause: lastConflict,
    });
  }

  async createTransactionDraft(
    db: Queryable,
    spaceId: string,
    bookId: string,
    userId: string,
    input: CreateTransactionDraftInput,
  ): Promise<FinanceDirectiveRow> {
    const postings = interpolateBlankAmount(input.postings);
    const directive = await this.createDirectiveDraft(db, spaceId, bookId, userId, {
      directiveType: "transaction",
      date: input.date,
      sequence: input.sequence,
      metadata: input.metadata,
    });

    await this.repository.insertTransaction(db, {
      spaceId,
      bookId,
      directiveId: directive.id,
      flag: input.flag ?? "*",
      payee: input.payee,
      narration: input.narration,
      externalId: input.externalId,
      importHash: input.importHash,
      tags: input.tags,
      links: input.links,
      metadata: input.metadata,
    });

    let sortOrder = 0;
    for (const posting of postings) {
      const account = await this.requireActiveAccount(
        db,
        spaceId,
        bookId,
        posting.accountId,
        input.date,
        userId,
      );
      const record = await this.buildPostingRecord(
        db,
        spaceId,
        bookId,
        directive.id,
        account,
        posting,
        sortOrder,
      );
      await this.repository.insertPosting(db, record);
      sortOrder += 1;
    }

    return directive;
  }

  async proposeDirective(
    db: Queryable,
    spaceId: string,
    bookId: string,
    directiveId: string,
  ): Promise<FinanceDirectiveRow> {
    return this.repository.updateDirectiveStatus(db, spaceId, bookId, directiveId, "proposed");
  }

  async postDirective(
    db: Queryable,
    spaceId: string,
    bookId: string,
    directiveId: string,
  ): Promise<FinanceDirectiveRow> {
    return withLockedBook(db, spaceId, bookId, (tx) =>
      this.postDirectiveLocked(tx, spaceId, bookId, directiveId));
  }

  private async postDirectiveLocked(
    db: Queryable, spaceId: string, bookId: string, directiveId: string,
  ): Promise<FinanceDirectiveRow> {
    const directive = await this.repository.findDirective(db, spaceId, bookId, directiveId);
    if (!directive) throw new Error("Directive not found");
    if (directive.status === "posted") return directive;
    if (directive.status === "voided") throw new Error("Cannot post a voided directive");
    await this.validateDirectiveAccountDates(db, spaceId, bookId, directive);
    if (directive.directive_type === "transaction") {
      const errors = await this.validateTransactionBalance(db, spaceId, bookId, directiveId);
      if (errors.length > 0) {
        throw new Error(errors.map((error) => error.message).join("; "));
      }
    }
    return this.repository.updateDirectiveStatus(db, spaceId, bookId, directiveId, "posted");
  }

  private async validateDirectiveAccountDates(
    db: Queryable, spaceId: string, bookId: string, directive: FinanceDirectiveRow,
  ): Promise<void> {
    const invalidAccount = await db.query(
      `SELECT a.id FROM finance_accounts a
        JOIN (
          SELECT account_id FROM finance_postings WHERE transaction_directive_id=$3
          UNION SELECT account_id FROM finance_balance_assertions WHERE directive_id=$3
          UNION SELECT account_id FROM finance_pad_directives WHERE directive_id=$3
          UNION SELECT source_account_id FROM finance_pad_directives WHERE directive_id=$3
          UNION SELECT account_id FROM finance_notes WHERE directive_id=$3
          UNION SELECT account_id FROM finance_documents WHERE directive_id=$3
        ) used ON used.account_id=a.id
       WHERE a.space_id=$1 AND a.book_id=$2
         AND (a.opened_at > $4::date OR a.closed_at < $4::date)
       LIMIT 1`, [spaceId, bookId, directive.id, directive.date],
    );
    if (invalidAccount.rows.length) throw new FinanceRuleError("Directive uses an account that is not open on its date");
  }

  async voidDirective(
    db: Queryable,
    spaceId: string,
    bookId: string,
    directiveId: string,
  ): Promise<FinanceDirectiveRow> {
    return this.repository.updateDirectiveStatus(db, spaceId, bookId, directiveId, "voided");
  }

  /** With a viewer, other members' private accounts are hidden. */
  listAccounts(
    db: Queryable,
    spaceId: string,
    bookId: string,
    viewerUserId?: string,
  ): Promise<FinanceAccountRow[]> {
    return this.repository.listAccounts(db, spaceId, bookId, viewerUserId);
  }

  findFinanceBook(db: Queryable, spaceId: string, bookId: string): Promise<FinanceBookRow | null> {
    return this.repository.findBook(db, spaceId, bookId);
  }

  listCommodities(db: Queryable, spaceId: string, bookId: string): Promise<FinanceCommodityRow[]> {
    return this.repository.listCommodities(db, spaceId, bookId);
  }

  listLedgerOptions(
    db: Queryable,
    spaceId: string,
    bookId: string,
  ): ReturnType<typeof financeDirectiveRepository.listLedgerOptions> {
    return financeDirectiveRepository.listLedgerOptions(db, spaceId, bookId);
  }

  listDirectives(
    db: Queryable,
    spaceId: string,
    bookId: string,
    filters?: {
      status?: DirectiveStatus;
      directiveType?: DirectiveType;
      importSourceId?: string;
      viewerUserId?: string;
    },
  ): Promise<FinanceDirectiveRow[]> {
    return this.repository.listDirectives(db, spaceId, bookId, filters);
  }

  listTransactions(
    db: Queryable,
    spaceId: string,
    bookId: string,
    viewerUserId?: string,
  ): ReturnType<typeof financeLedgerRepository.listTransactions> {
    return this.repository.listTransactions(db, spaceId, bookId, viewerUserId);
  }

  /** With a viewer, another member's private account behaves as not found. */
  async getAccountLedger(
    db: Queryable,
    spaceId: string,
    bookId: string,
    accountId: string,
    /** Required. Do not omit the viewer: a caller that omits it would read any account. */
    viewerUserId: string,
  ): Promise<FinancePostingRow[]> {
    const account = await this.repository.findAccountForViewer(db, spaceId, bookId, accountId, viewerUserId);
    if (!account) throw new AccountNotFoundError();
    return this.repository.getAccountLedger(db, spaceId, bookId, accountId, viewerUserId);
  }

  async computeBalances(
    db: Queryable,
    spaceId: string,
    bookId: string,
    options: { viewerUserId: string; scope?: BalanceScope },
  ): Promise<FinanceBalancePosition[]> {
    const scope = options.scope ?? "all";
    // Visibility is the repository's, not a second copy of it here; `scope` is
    // a display filter the person chose, which is a different question.
    const accounts = await this.repository.listAccounts(db, spaceId, bookId, options.viewerUserId);
    const included = new Set(
      accounts
        .filter((account) => {
          if (scope === "shared") return account.owner_user_id === null;
          if (scope === "personal") {
            return options.viewerUserId
              ? account.owner_user_id === options.viewerUserId
              : account.owner_user_id !== null;
          }
          return true;
        })
        .map((account) => account.id),
    );

    const postings = await this.repository.getPostedPostings(db, spaceId, bookId, options.viewerUserId);
    const byAccount = new Map<string, { accountName: string; inventory: Inventory }>();
    for (const posting of postings) {
      if (!posting.amount_text || !posting.commodity_symbol) continue;
      if (!included.has(posting.account_id)) continue;
      const key = posting.account_id;
      const current = byAccount.get(key) ?? {
        accountName: posting.account_name,
        inventory: Inventory.empty(),
      };
      current.inventory.addPosition(
        new Position(Amount.of(posting.amount_text, posting.commodity_symbol)),
      );
      byAccount.set(key, current);
    }

    return [...byAccount.entries()].map(([accountId, value]) => ({
      accountId,
      accountName: value.accountName,
      positions: value.inventory.positions().map((position) => position.toString()),
    }));
  }

  /**
   * The book's validation report, for one person.
   *
   * Scoped to what they can see: a balance error names the account it is about
   * ("Posting for Assets:Alice:Secret …"), so validating every transaction in
   * the book and handing the list back reported other members' private account
   * names to whoever pressed the button. This is a report, not the posting
   * gate — `postImportBatch` validates the directives it is about to post, and
   * that one must see all of them.
   */
  async validateBook(
    db: Queryable,
    spaceId: string,
    bookId: string,
    viewerUserId: string,
  ): Promise<ValidateBookResult> {
    const errors: FinanceValidationError[] = [];
    const posted = await this.repository.listTransactions(db, spaceId, bookId, viewerUserId, true);
    const groups = await this.repository.postingsByTransaction(db, spaceId, bookId, posted.map(t => t.directive_id), viewerUserId);
    for (const transaction of posted) {
      errors.push(...this.balanceErrors(transaction.directive_id, groups.get(transaction.directive_id) ?? []));
    }
    return { errors };
  }

  parseBeancount(text: string, filename?: string): LedgerLoadResult {
    return financeLedgerEngine.loadFromText(text, filename);
  }

  importBeancount(
    db: Queryable,
    spaceId: string,
    bookId: string,
    userId: string,
    input: ImportBeancountInput,
  ): Promise<ImportBatchResult> {
    return importBeancountToDb(db, spaceId, bookId, userId, input);
  }

  listImportBatches(db: Queryable, spaceId: string, bookId: string, userId: string, offset: number) {
    return listImportBatches(db, spaceId, bookId, userId, offset);
  }

  getImportBatch(db: Queryable, spaceId: string, bookId: string, userId: string, importSourceId: string): Promise<ImportBatchResult> {
    return getImportBatch(db, spaceId, bookId, userId, importSourceId);
  }

  retryImportBatch(db: Queryable, spaceId: string, bookId: string, userId: string, importSourceId: string): Promise<ImportBatchResult> {
    return retryImportBatch(db, spaceId, bookId, userId, importSourceId);
  }

  applyImportEntryMapping(
    db: Queryable,
    spaceId: string,
    bookId: string,
    userId: string,
    importSourceId: string,
    entryId: string,
    accountMapping: Record<string, string>,
  ): Promise<ImportBatchResult> {
    return applyImportEntryMapping(db, spaceId, bookId, userId, importSourceId, entryId, accountMapping);
  }

  decideImportEntryReview(
    db: Queryable,
    spaceId: string,
    bookId: string,
    userId: string,
    importSourceId: string,
    decision: ImportReviewDecision,
    entryIds: readonly string[] | null,
  ): Promise<ImportBatchResult> {
    return decideImportEntryReview(db, spaceId, bookId, userId, importSourceId, decision, entryIds);
  }

  exportBeancount(
    db: Queryable,
    spaceId: string,
    bookId: string,
    userId: string,
  ): Promise<ExportBeancountResult> {
    return exportBeancountFromDb(db, spaceId, bookId, userId);
  }

  async postImportBatch(
    db: Queryable,
    spaceId: string,
    bookId: string,
    importSourceId: string,
    proposalId?: string | null,
  ): Promise<{ posted: number }> {
    return withLockedBook(db, spaceId, bookId, (tx) =>
      this.postImportBatchLocked(tx, spaceId, bookId, importSourceId, proposalId));
  }

  private async postImportBatchLocked(
    db: Queryable, spaceId: string, bookId: string, importSourceId: string, proposalId?: string | null,
  ): Promise<{ posted: number }> {
    const directives = await this.repository.listDirectives(db, spaceId, bookId, {
      importSourceId,
    });
    const pending = directives.filter(
      (directive) => directive.status === "draft" || directive.status === "proposed",
    );
    const errors: FinanceValidationError[] = [];
    for (const directive of pending) {
      await this.validateDirectiveAccountDates(db, spaceId, bookId, directive);
      if (directive.directive_type !== "transaction") continue;
      errors.push(...(await this.validateTransactionBalance(db, spaceId, bookId, directive.id)));
    }
    if (errors.length > 0) {
      throw new Error(errors.map((error) => error.message).join("; "));
    }
    const posted = await this.repository.postDirectivesByIds(
      db,
      spaceId,
      bookId,
      pending.map((directive) => directive.id),
      proposalId,
    );
    return { posted };
  }

  private async requireActiveAccount(
    db: Queryable,
    spaceId: string,
    bookId: string,
    accountId: string,
    date: string,
    viewerUserId: string,
  ): Promise<FinanceAccountRow> {
    // Resolved as this person sees the book: posting to an account they cannot
    // read would both write into it and confirm it exists.
    const account = await this.repository.findAccountForViewer(db, spaceId, bookId, accountId, viewerUserId);
    if (!account) throw new Error(`Unknown account: ${accountId}`);
    if (account.opened_at > date) {
      throw new Error(`Account is not open yet: ${account.name}`);
    }
    // A day's close sorts after its transactions (sort.ts), so a posting on
    // the closing date is valid here as it is in the Beancount validation.
    if (account.closed_at && account.closed_at < date) {
      throw new Error(`Account is closed: ${account.name}`);
    }
    return account;
  }

  private async buildPostingRecord(
    db: Queryable,
    spaceId: string,
    bookId: string,
    directiveId: string,
    account: FinanceAccountRow,
    posting: TransactionPostingInput,
    sortOrder: number,
  ): Promise<InsertPostingRecord> {
    if (!posting.amount) {
      return {
        spaceId,
        bookId,
        transactionDirectiveId: directiveId,
        accountId: account.id,
        accountName: account.name,
        sortOrder,
        flag: posting.flag,
        metadata: posting.metadata,
      };
    }

    const amount = parseDecimal(posting.amount.number);
    assertCommoditySymbol(posting.amount.commoditySymbol);
    if (
      account.commodity_constraints &&
      !account.commodity_constraints.includes(posting.amount.commoditySymbol)
    ) {
      throw new Error(
        `Commodity ${posting.amount.commoditySymbol} is not allowed for account ${account.name}`,
      );
    }
    const commodity = await this.repository.findCommodityBySymbol(
      db,
      spaceId,
      bookId,
      posting.amount.commoditySymbol,
    );
    if (!commodity) throw new Error(`Unknown commodity: ${posting.amount.commoditySymbol}`);

    return {
      spaceId,
      bookId,
      transactionDirectiveId: directiveId,
      accountId: account.id,
      accountName: account.name,
      amountText: amount.decimal,
      amountScale: amount.scale,
      commodityId: commodity.id,
      commoditySymbol: commodity.symbol,
      sortOrder,
      flag: posting.flag,
      metadata: posting.metadata,
    };
  }

  private async validateTransactionBalance(
    db: Queryable,
    spaceId: string,
    bookId: string,
    directiveId: string,
  ): Promise<FinanceValidationError[]> {
    const postings = await this.repository.getTransactionPostings(db, spaceId, bookId, directiveId);
    return this.balanceErrors(directiveId, postings);
  }

  private balanceErrors(directiveId: string, postings: FinancePostingRow[]): FinanceValidationError[] {
    if (postings.length < 2) {
      return [
        {
          code: "transaction_postings_min",
          message: "Posted transaction must have at least two postings",
          directiveId,
        },
      ];
    }

    return transactionBalanceErrors(postings.map((posting) => postingEntryFromRow(posting))).map(
      (error) => ({ ...error, directiveId }),
    );
  }
}

export const financeLedgerService = new FinanceLedgerService();

/**
 * The one posting left without an amount takes the negated sum of the others,
 * as Beancount interpolates it. The form offers this ("blank = auto"); stored
 * blank, the transaction could never be posted. Left as it is when the other
 * amounts span currencies, which posting then reports as incomplete.
 */
function interpolateBlankAmount(postings: TransactionPostingInput[]): TransactionPostingInput[] {
  const blank = postings.filter((posting) => !posting.amount);
  if (blank.length !== 1) return postings;
  const amounts = postings.flatMap((posting) =>
    posting.amount ? [Amount.of(posting.amount.number, posting.amount.commoditySymbol)] : []);
  const currency = amounts[0]?.currency;
  if (!currency || amounts.some((amount) => amount.currency !== currency)) return postings;
  const residual = amounts.reduce((sum, amount) => sum.add(amount), Amount.of("0", currency)).negate();
  return postings.map((posting) =>
    posting === blank[0]
      ? { ...posting, amount: { number: residual.number.decimal, commoditySymbol: currency } }
      : posting);
}

export { rootTypeForAccountName };

export { AccountNotFoundError, FinanceRuleError } from "./errors.js";
