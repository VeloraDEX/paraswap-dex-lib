import { DeepReadonly } from 'ts-essentials';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { MultiCallParams } from '../../lib/multi-wrapper';
import { StatefulEventSubscriber } from '../../stateful-event-subscriber';
import { BlockHeader, Log, Logger } from '../../types';
import {
  applyLog,
  bookKey,
  BookStateMismatchError,
  decodeLog,
  emptyBook,
  SetLog,
  TakeLog,
  touchedLevels,
} from './book';
import { LIMIT_ORDERS_ADDRESS } from './config';
import { isValidLevel } from './levels';
import { decodeLevelDepths, encodeLevelDepthsCall, bookId } from './storage';
import { BookState, DexParams, LimitOrdersState } from './types';

// levels read by one sload call
const LEVELS_PER_CALL = 100;
// 16 calls read at most 3,200 cold slots (about 6.7M gas before overhead).
const CALLS_PER_BATCH = 16;
const MIN_LOGS_BLOCK_RANGE = 100;
const SCAN_CACHE_KEY = 'scan-v1';
const SCAN_CACHE_TTL_SECONDS = 30 * 24 * 60 * 60;

// Ethers may wrap the provider's JSON-RPC error in a SERVER_ERROR.
function rangeTooWide(error: unknown): boolean {
  const rpc = error as {
    status?: number;
    message?: string;
    error?: { message?: string };
  };
  const message = [rpc?.error?.message, rpc?.message ?? String(error)].join(
    ' ',
  );
  return (
    rpc?.status === 413 ||
    /block range|range (is )?too (wide|large)|too many (results|logs)|query returned more than|response size|(limit|ranges? over).*\d+ blocks/i.test(
      message,
    )
  );
}

type BookLog = TakeLog | SetLog;

// Levels of each book that may be live: [asks, bids]
type Candidates = Record<string, [Set<number>, Set<number>]>;

// Every level that is live after `block` is listed here or placed by a later
// log, so a scan can resume from `block` instead of the deployment.
type ScanCheckpoint = {
  block: number;
  levels: Record<string, [number[], number[]]>;
};

// Tracks the fillable depth of every level of every book. The contract has no
// list of books and logs without topics, so books are found by reading all of
// its logs; depth is then read from storage and kept current from the logs.
export class EkuboLimitOrdersBooks extends StatefulEventSubscriber<LimitOrdersState> {
  constructor(
    parentName: string,
    private readonly network: number,
    dexHelper: IDexHelper,
    logger: Logger,
    private readonly config: DexParams,
  ) {
    super(parentName, 'books', dexHelper, logger);

    this.addressesSubscribed = [LIMIT_ORDERS_ADDRESS];
  }

  protected processLog(
    state: DeepReadonly<LimitOrdersState>,
    log: Readonly<Log>,
  ): DeepReadonly<LimitOrdersState> | null {
    const decoded = decodeLog(log.data);
    if (!decoded) {
      this.logger.warn(
        `${this.parentName}: unexpected log in block ${log.blockNumber}`,
      );
      return null;
    }

    const key = bookKey(decoded.token0, decoded.token1);
    const book = state.books[key] ?? emptyBook(decoded.token0, decoded.token1);

    return {
      books: { ...state.books, [key]: applyLog(book, decoded) },
    };
  }

  // A log that does not fit the tracked depth means the state is wrong, so
  // the whole block is read from the contract instead.
  protected async processBlockLogs(
    state: DeepReadonly<LimitOrdersState>,
    logs: Readonly<Log>[],
    blockHeader: Readonly<BlockHeader>,
  ): Promise<DeepReadonly<LimitOrdersState> | null> {
    try {
      return await super.processBlockLogs(state, logs, blockHeader);
    } catch (e) {
      if (!(e instanceof BookStateMismatchError) || !logs.length) throw e;

      this.logger.warn(
        `${this.parentName}: regenerating state at block ${logs[0].blockNumber}: ${e.message}`,
      );
      return this.generateState(logs[0].blockNumber);
    }
  }

  async generateState(
    blockNumber: number,
  ): Promise<DeepReadonly<LimitOrdersState>> {
    const saved = await this.loadCheckpoint();
    const checkpoint = saved && saved.block < blockNumber ? saved : null;

    const candidates: Candidates = {};
    const tokens: Record<string, [string, string]> = {};
    const candidate = (token0: string, token1: string) => {
      const key = bookKey(token0, token1);
      tokens[key] = [token0, token1];
      return (candidates[key] ??= [new Set(), new Set()]);
    };

    for (const [key, [asks, bids]] of Object.entries(
      checkpoint?.levels ?? {},
    )) {
      const [token0, token1] = key.split('_');
      const sides = candidate(token0, token1);
      asks.forEach(level => sides[0].add(level));
      bids.forEach(level => sides[1].add(level));
    }

    // Keep only the reorg window in memory. A cold start may scan the
    // entire log history even for a book with just a few distinct levels.
    const recent: Record<string, BookLog[]> = {};
    await this.scan(
      checkpoint ? checkpoint.block + 1 : this.config.deploymentBlock,
      blockNumber,
      (log, block) => {
        const sides = candidate(log.token0, log.token1);
        if (log.kind === 'set') {
          for (const { isToken1, level } of touchedLevels(log)) {
            sides[isToken1 ? 1 : 0].add(level);
          }
        }
        if (block > blockNumber - this.config.reorgBlocks) {
          const key = bookKey(log.token0, log.token1);
          (recent[key] ??= []).push(log);
        }
      },
    );

    const books = await this.readBooks(candidates, tokens, blockNumber);

    await this.saveCheckpoint(blockNumber, saved, candidates, books, recent);

    return { books };
  }

  private async readBooks(
    candidates: Candidates,
    tokens: Record<string, [string, string]>,
    blockNumber: number,
  ): Promise<Record<string, BookState>> {
    const calls: MultiCallParams<bigint[]>[] = [];
    const targets: { key: string; isToken1: boolean; levels: number[] }[] = [];

    for (const [key, sides] of Object.entries(candidates)) {
      const id = bookId(...tokens[key]);

      sides.forEach((side, i) => {
        const levels = Array.from(side);
        for (let j = 0; j < levels.length; j += LEVELS_PER_CALL) {
          const chunk = levels.slice(j, j + LEVELS_PER_CALL);
          targets.push({ key, isToken1: i === 1, levels: chunk });
          calls.push({
            target: LIMIT_ORDERS_ADDRESS,
            callData: encodeLevelDepthsCall(id, i === 1, chunk),
            decodeFunction: decodeLevelDepths,
          });
        }
      });
    }

    const results = calls.length
      ? await this.dexHelper.multiWrapper.aggregate<bigint[]>(
          calls,
          blockNumber,
          CALLS_PER_BATCH,
        )
      : [];

    const books: Record<string, BookState> = {};
    for (const key of Object.keys(candidates)) {
      books[key] = emptyBook(...tokens[key]);
    }

    targets.forEach(({ key, isToken1, levels }, i) => {
      if (results[i]?.length !== levels.length) {
        throw new Error(`Incomplete level depths for ${key}`);
      }
      const side = isToken1 ? books[key].bids : books[key].asks;
      levels.forEach((level, j) => {
        const depth = results[i][j];
        if (depth !== 0n) side[level] = depth;
      });
    });

    return books;
  }

  // Only shrink the window on range/size errors. Probe a wider window again
  // once past a dense stretch of logs, and start each new scan at full size.
  private async scan(
    fromBlock: number,
    toBlock: number,
    onLog: (log: BookLog, blockNumber: number) => void,
  ): Promise<void> {
    let range = this.config.logsBlockRange;
    let successes = 0;
    let retries = 0;
    let from = fromBlock;
    while (from <= toBlock) {
      const to = Math.min(from + range - 1, toBlock);

      let logs;
      try {
        logs = await this.dexHelper.provider.getLogs({
          address: LIMIT_ORDERS_ADDRESS,
          fromBlock: from,
          toBlock: to,
        });
      } catch (e) {
        successes = 0;
        if (rangeTooWide(e)) {
          if (to - from + 1 <= MIN_LOGS_BLOCK_RANGE) throw e;
          range = Math.max(MIN_LOGS_BLOCK_RANGE, Math.floor(range / 2));
        } else {
          if (retries >= 2) throw e;
          const delay = 250 * 2 ** retries++;
          await new Promise(resolve => setTimeout(resolve, delay));
        }
        continue;
      }

      retries = 0;
      if (++successes === 16) {
        range = Math.min(this.config.logsBlockRange, 2 * range);
        successes = 0;
      }
      for (const { blockNumber, data } of logs) {
        const log = decodeLog(data);
        if (log) onLog(log, blockNumber);
      }
      from = to + 1;
    }
  }

  private async loadCheckpoint(): Promise<ScanCheckpoint | null> {
    try {
      const raw = await this.dexHelper.cache.get(
        this.parentName,
        this.network,
        SCAN_CACHE_KEY,
      );
      if (!raw) return null;

      const checkpoint: ScanCheckpoint = JSON.parse(raw);
      if (
        !Number.isSafeInteger(checkpoint.block) ||
        checkpoint.block < this.config.deploymentBlock ||
        !checkpoint.levels ||
        typeof checkpoint.levels !== 'object' ||
        Array.isArray(checkpoint.levels) ||
        !Object.entries(checkpoint.levels).every(
          ([key, sides]) =>
            /^0x[0-9a-f]{40}_0x[0-9a-f]{40}$/.test(key) &&
            Array.isArray(sides) &&
            sides.length === 2 &&
            sides.every(
              side => Array.isArray(side) && side.every(isValidLevel),
            ),
        )
      ) {
        return null;
      }
      return checkpoint;
    } catch (e) {
      this.logger.warn(`${this.parentName}: failed to load scan position`, e);
      return null;
    }
  }

  // Keeps the levels that are live, plus the ones that logs newer than the
  // saved block may have emptied: a reorg can bring those back without a log
  // that the next scan would see.
  private async saveCheckpoint(
    blockNumber: number,
    saved: ScanCheckpoint | null,
    candidates: Candidates,
    books: Record<string, BookState>,
    recent: Record<string, BookLog[]>,
  ): Promise<void> {
    const block = blockNumber - this.config.reorgBlocks;
    if (block < this.config.deploymentBlock) return;
    if (saved && block <= saved.block) return;

    const levels: ScanCheckpoint['levels'] = {};

    for (const [key, sides] of Object.entries(candidates)) {
      const book = books[key];
      const recentLogs = recent[key] ?? [];

      const kept = sides.map((side, i) => {
        const isToken1 = i === 1;
        const live = isToken1 ? book.bids : book.asks;

        return Array.from(side).filter(
          level =>
            level in live ||
            recentLogs.some(log =>
              log.kind === 'set'
                ? touchedLevels(log).some(
                    touched =>
                      touched.isToken1 === isToken1 && touched.level === level,
                  )
                : level >= Math.min(log.startLevel, log.limitLevel) &&
                  level <= Math.max(log.startLevel, log.limitLevel),
            ),
        );
      });

      levels[key] = [kept[0], kept[1]];
    }

    try {
      await this.dexHelper.cache.setex(
        this.parentName,
        this.network,
        SCAN_CACHE_KEY,
        SCAN_CACHE_TTL_SECONDS,
        JSON.stringify({ block, levels } satisfies ScanCheckpoint),
      );
    } catch (e) {
      this.logger.warn(`${this.parentName}: failed to save scan position`, e);
    }
  }
}
