import { DeepReadonly } from 'ts-essentials';
import { BlockHeader } from 'web3-eth';
import { Log, Logger } from '../../types';
import { StatefulEventSubscriber } from '../../stateful-event-subscriber';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { MultiCallParams } from '../../lib/multi-wrapper';
import { extractSuccessAndValue } from '../../lib/decoders';
import { DexParams, PoolState } from './types';
import {
  applyLog,
  cloneState,
  decodePositionWord,
  emptyState,
  oloBookIface,
  OloStateError,
  setSlotWord,
  subOrder,
} from './book-state';
import {
  ColdStartError,
  ColdStartPackage,
  coldStartUrl,
  stateFromColdStart,
} from './cold-start';

const COLD_START_TIMEOUT_MS = 20_000;

// The whole book as one event subscriber: the book is a single contract whose
// logs carry every market, so one subscription to its address follows them all.
//
// The chain keeps no sorted book and positions cannot be listed on chain
// (limitorder-org/v1-periphery, docs/OLO_INDEXING.md, section 5.7), so the
// state cannot be read by multicall alone. `generateState` starts from the
// published cold-start package when one is configured (cold-start.ts), or
// else from nothing at the deployment block; replays the book's logs from
// there; then reads every order it holds (`orderWord`, `batchOf`) and every
// market (`marketCount`, `configOf`) at the same block and keeps the chain's
// words where they differ. A package that fails any check is dropped for the
// full replay. Reorgs are the base class's: states are kept per block and
// rolled back.
export class OloBookEventPool extends StatefulEventSubscriber<PoolState> {
  constructor(
    readonly parentName: string,
    protected network: number,
    protected dexHelper: IDexHelper,
    logger: Logger,
    protected params: DexParams,
  ) {
    super(parentName, `${parentName}_${params.book}`, dexHelper, logger);
    this.addressesSubscribed = [params.book];
  }

  protected processLog(
    state: DeepReadonly<PoolState>,
    log: Readonly<Log>,
  ): DeepReadonly<PoolState> | null {
    const next = cloneState(state as PoolState);
    return applyLog(next, log) ? next : null;
  }

  // One copy of the state per block, not per log; a log the reducer cannot
  // follow makes it rebuild the state at that block from the chain.
  protected async processBlockLogs(
    state: DeepReadonly<PoolState>,
    logs: Readonly<Log>[],
    blockHeader: Readonly<BlockHeader>,
  ): Promise<DeepReadonly<PoolState> | null> {
    const next = cloneState(state as PoolState);
    let changed = false;
    try {
      for (const log of logs) changed = applyLog(next, log) || changed;
    } catch (e) {
      if (!(e instanceof OloStateError)) throw e;
      const blockNumber = logs[0].blockNumber;
      this.logger.warn(
        `${this.parentName}: ${e.message} at block ${blockNumber}: rebuilding the state`,
      );
      return this.generateState(blockNumber);
    }
    return changed ? next : null;
  }

  async generateState(
    blockNumber: number | 'latest' = 'latest',
  ): Promise<DeepReadonly<PoolState>> {
    const toBlock =
      blockNumber === 'latest'
        ? await this.dexHelper.provider.getBlockNumber()
        : blockNumber;
    if (this.params.coldStartUrl) {
      try {
        return await this.fromColdStart(toBlock);
      } catch (e) {
        this.logger.warn(
          `${this.parentName}: cold start failed (${
            (e as Error).message
          }): replaying from the deployment`,
        );
      }
    }
    const state = emptyState();
    await this.replay(state, this.params.startBlock, toBlock);
    await this.checkWithChain(state, toBlock);
    return state;
  }

  /**
   * The published cold-start package, its block's hash checked, the logs after
   * it applied, then every order and market checked with the chain at
   * `toBlock`. Throws when the package cannot be used.
   */
  private async fromColdStart(toBlock: number): Promise<PoolState> {
    const url = coldStartUrl(this.params.coldStartUrl!, this.network);
    const pkg = await this.dexHelper.httpRequest.get<ColdStartPackage>(
      url,
      COLD_START_TIMEOUT_MS,
    );
    const state = stateFromColdStart(pkg, {
      chainId: this.network,
      book: this.params.book,
      startBlock: this.params.startBlock,
    });
    if (pkg.block > toBlock) {
      throw new ColdStartError(`package block ${pkg.block} after ${toBlock}`);
    }
    const block = await this.dexHelper.provider.getBlock(pkg.block);
    if (!block || block.hash.toLowerCase() !== pkg.blockHash.toLowerCase()) {
      throw new ColdStartError(`block ${pkg.block} hash differs`);
    }
    await this.replay(state, pkg.block + 1, toBlock);
    // a market the package lacks or misstates is a package not to use
    await this.checkWithChain(state, toBlock, true);
    this.logger.info(
      `${this.parentName}: cold start from block ${pkg.block} to ${toBlock}`,
    );
    return state;
  }

  /** The book's logs of blocks `from` .. `toBlock`, applied to `state` in order. */
  private async replay(state: PoolState, from: number, toBlock: number) {
    const { book, logsBlockRange } = this.params;
    let range = logsBlockRange;
    while (from <= toBlock) {
      const to = Math.min(from + range - 1, toBlock);
      let logs: Log[];
      try {
        logs = (await this.dexHelper.provider.getLogs({
          address: book,
          fromBlock: from,
          toBlock: to,
        })) as unknown as Log[];
      } catch (e) {
        // a provider that refuses the range (too many logs or blocks): halve it
        if (range <= 1) throw e;
        range = Math.max(1, Math.floor(range / 2));
        continue;
      }
      logs.sort(
        (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex,
      );
      for (const log of logs) applyLog(state, log);
      from = to + 1;
    }
  }

  /**
   * Every order and every slot the state holds read from the chain at
   * `blockNumber`, the chain's word kept where they differ; and the markets:
   * `marketCount()` and each market's current config word (`configOf`). With
   * `strictMarkets`, a market that differs throws (a cold start falls back to
   * the full replay); otherwise it is logged.
   */
  private async checkWithChain(
    state: PoolState,
    blockNumber: number,
    strictMarkets = false,
  ) {
    const calls: MultiCallParams<string | undefined>[] = [];
    const checks: ((ret: string) => void)[] = [];
    const raw = (r: any) => {
      const [ok, value] = extractSuccessAndValue(r);
      return ok ? (value as string) : undefined;
    };
    const read = (
      fn: string,
      args: unknown[],
      apply: (result: any) => void,
    ) => {
      calls.push({
        target: this.params.book,
        callData: oloBookIface.encodeFunctionData(fn, args),
        decodeFunction: raw,
      });
      checks.push(ret => apply(oloBookIface.decodeFunctionResult(fn, ret)));
    };

    let mismatches = 0;
    const marketErrors: string[] = [];
    const markets = Object.values(state.markets);
    read('marketCount', [], r => {
      if (Number(r[0]) !== markets.length) {
        marketErrors.push(
          `${Number(r[0])} markets on chain, ${markets.length} held`,
        );
      }
    });
    for (const market of markets) {
      const ver = market.versions[market.currentVersion];
      read('configOf', [market.marketId], r => {
        if (BigInt(r[0].toString()) !== BigInt(ver.c)) {
          marketErrors.push(`market ${market.marketId} config differs`);
        }
      });
    }
    for (const market of markets) {
      for (const ver of Object.values(market.versions)) {
        for (const pos of Object.keys(ver.positions)) {
          read('orderWord', [ver.c, pos], r => {
            const order = decodePositionWord(BigInt(r[0].toString()));
            const mine = ver.positions[pos];
            if (
              !order ||
              order.tick !== mine.tick ||
              order.q !== mine.q ||
              order.open !== mine.open ||
              order.isBid !== mine.isBid
            ) {
              mismatches++;
              if (order) ver.positions[pos] = order;
              else delete ver.positions[pos];
            }
          });
        }
        for (const key of Object.keys(ver.slots)) {
          const [maker, slot] = key.split('_');
          read('batchOf', [ver.c, maker, slot], r => {
            const word = BigInt(r.word.toString());
            const mine = ver.slots[key];
            for (let i = 0; i < 4; i++) {
              const a = JSON.stringify(subOrder(word, i), big);
              if (a !== JSON.stringify(subOrder(mine, i), big)) {
                mismatches++;
                setSlotWord(ver, key, word);
                break;
              }
            }
          });
        }
      }
    }
    const results = await this.dexHelper.multiWrapper.tryAggregate(
      false,
      calls,
      blockNumber,
      this.dexHelper.multiWrapper.defaultBatchSize,
      false,
    );
    results.forEach((r, i) => {
      if (r.success && r.returnData) checks[i](r.returnData);
      else if (i <= markets.length) marketErrors.push('market read failed');
    });
    if (marketErrors.length) {
      const message = `markets at block ${blockNumber}: ${marketErrors.join(
        '; ',
      )}`;
      if (strictMarkets) throw new ColdStartError(message);
      this.logger.error(`${this.parentName}: ${message}`);
    }
    if (mismatches) {
      this.logger.error(
        `${this.parentName}: ${mismatches} orders differed from the chain at block ${blockNumber} (the chain's kept)`,
      );
    }
  }
}

const big = (_: string, v: unknown) =>
  typeof v === 'bigint' ? v.toString() : v;
