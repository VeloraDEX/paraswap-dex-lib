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
  subOrder,
} from './book-state';

// The whole book as one event subscriber: the book is a single contract whose
// logs carry every market, so one subscription to its address follows them all.
//
// The chain keeps no sorted book and positions cannot be listed on chain
// (limitorder-org/v1-periphery, docs/OLO_INDEXING.md, section 5.7), so the
// state cannot be read by multicall alone. `generateState` replays the book's
// logs from its deployment block, then reads every order the replay found
// live (`orderWord`, `batchOf`) at the same block and keeps the chain's words
// where they differ. Reorgs are the base class's: states are kept per block and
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
    const state = await this.replay(toBlock);
    await this.checkWithChain(state, toBlock);
    return state;
  }

  /** The book's logs from its deployment to `toBlock`, applied in order. */
  private async replay(toBlock: number): Promise<PoolState> {
    const state = emptyState();
    const { book, startBlock, logsBlockRange } = this.params;
    let from = startBlock;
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
    return state;
  }

  /**
   * Every order the replay holds, and every slot it holds, read from the chain
   * at `blockNumber`; the chain's word wins where they differ.
   */
  private async checkWithChain(state: PoolState, blockNumber: number) {
    type Check = { apply: (word: bigint, set?: bigint) => void };
    const calls: MultiCallParams<{ word: bigint } | undefined>[] = [];
    const checks: Check[] = [];
    const decodeWord = (r: any) => {
      const [ok, value] = extractSuccessAndValue(r);
      if (!ok) return undefined;
      return {
        word: BigInt(
          oloBookIface.decodeFunctionResult('orderWord', value)[0].toString(),
        ),
      };
    };
    const decodeBatch = (r: any) => {
      const [ok, value] = extractSuccessAndValue(r);
      if (!ok) return undefined;
      return {
        word: BigInt(
          oloBookIface.decodeFunctionResult('batchOf', value).word.toString(),
        ),
      };
    };
    let mismatches = 0;
    for (const market of Object.values(state.markets)) {
      for (const ver of Object.values(market.versions)) {
        for (const pos of Object.keys(ver.positions)) {
          calls.push({
            target: this.params.book,
            callData: oloBookIface.encodeFunctionData('orderWord', [
              ver.c,
              pos,
            ]),
            decodeFunction: decodeWord,
          });
          checks.push({
            apply: word => {
              const order = decodePositionWord(word);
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
            },
          });
        }
        for (const key of Object.keys(ver.slots)) {
          const [maker, slot] = key.split('_');
          calls.push({
            target: this.params.book,
            callData: oloBookIface.encodeFunctionData('batchOf', [
              ver.c,
              maker,
              slot,
            ]),
            decodeFunction: decodeBatch,
          });
          checks.push({
            apply: word => {
              const mine = ver.slots[key];
              let same = true;
              for (let i = 0; i < 4; i++) {
                const a = subOrder(word, i);
                const b = subOrder(mine, i);
                if (JSON.stringify(a, big) !== JSON.stringify(b, big))
                  same = false;
              }
              if (!same) {
                mismatches++;
                ver.slots[key] = word;
              }
            },
          });
        }
      }
    }
    if (calls.length === 0) return;
    const results = await this.dexHelper.multiWrapper.tryAggregate(
      false,
      calls,
      blockNumber,
      this.dexHelper.multiWrapper.defaultBatchSize,
      false,
    );
    results.forEach((r, i) => {
      if (r.success && r.returnData) checks[i].apply(r.returnData.word);
    });
    if (mismatches) {
      this.logger.error(
        `${this.parentName}: ${mismatches} orders differed from the chain at block ${blockNumber} (the chain's kept)`,
      );
    }
  }
}

const big = (_: string, v: unknown) =>
  typeof v === 'bigint' ? v.toString() : v;
