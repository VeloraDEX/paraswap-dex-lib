import { DeepReadonly } from 'ts-essentials';
import { BlockHeader } from 'web3-eth';
import { Interface } from '@ethersproject/abi';
import { Log, Logger } from '../../types';
import { StatefulEventSubscriber } from '../../stateful-event-subscriber';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { MultiCallParams } from '../../lib/multi-wrapper';
import { extractSuccessAndValue } from '../../lib/decoders';
import { DexParams, PoolState, Seat } from './types';
import {
  applyLog,
  bindingKey,
  brokerFactoryIface,
  brokerIface,
  cloneState,
  decodePositionWord,
  emptyState,
  oloBookIface,
  OloStateError,
  ReduceContext,
  sameOrder,
  setSlotWord,
  strategyFactoryIface,
  strategyIface,
  subOrder,
} from './book-state';
import {
  ColdStartError,
  ColdStartPackage,
  coldStartUrl,
  stateFromColdStart,
} from './cold-start';

const COLD_START_TIMEOUT_MS = 20_000;
// The most addresses one eth_getLogs names (public providers cap it at 10).
const MAX_LOG_ADDRESSES = 10;
// The most eth_getLogs requests in flight at once.
const MAX_LOG_REQUESTS = 4;
// The pause before a refused range is fetched again, smaller; it grows with
// each refusal in a row, up to eight times.
const LOG_RETRY_DELAY_MS = 500;
// The fetches in a row that a halved range must pass before it doubles again.
const LOG_RANGE_REGROW_AFTER = 4;
// The refusals in a row a range of one block may meet before the replay fails.
const LOG_SINGLE_BLOCK_RETRIES = 5;

// The whole book as one event subscriber, with the Flip to Make contracts whose
// pairs make pending-flip liquidity: the book (every market), the two
// factories, and each genuine clone and its strategy as they are created. One
// subscriber over all of them applies their logs in one order, as the chain
// ran them (a strategy's PairSet binds the leg its clone's Placed rested just
// before, in the same transaction).
//
// The chain keeps no sorted book and positions cannot be listed on chain
// (limitorder-org/v1-periphery, docs/OLO_INDEXING.md, section 5.7), so the
// state cannot be read by multicall alone. `generateState` starts from the
// published cold-start package when one is configured (cold-start.ts), or
// else from nothing at the deployment block; replays the logs from there;
// then reads at the same block every order and slot it holds (`orderWord`,
// `batchOf`), every market (`marketCount`, `configOf`), and every strategy's
// policy, pairs and leg records, its clone's pause and its seat there; it keeps
// the chain's words where they differ. A package's brokers and strategies are
// first checked to be the factories' own. A package that fails any check is
// dropped for the full replay. Reorgs are the base class's: states are kept per
// block and rolled back.
export class OloBookEventPool extends StatefulEventSubscriber<PoolState> {
  constructor(
    readonly parentName: string,
    protected network: number,
    protected dexHelper: IDexHelper,
    logger: Logger,
    protected params: DexParams,
  ) {
    super(parentName, `${parentName}_${params.book}`, dexHelper, logger);
    this.addressesSubscribed = [
      params.book,
      params.brokerFactory,
      params.flipStrategyFactory,
    ].map(a => a.toLowerCase());
  }

  /**
   * Logs of clones and strategies from blocks after the one that created
   * them, fetched when they were found (sorted): the block manager fetched
   * those blocks' logs before it knew the addresses. Each is applied with its
   * block.
   */
  private ahead: Log[] = [];
  /** The last block of the update being applied. */
  private updateEnd = 0;

  /** The pause before a refused log range is fetched again (LOG_RETRY_DELAY_MS). */
  protected logRetryDelayMs = LOG_RETRY_DELAY_MS;

  private context() {
    return new ReduceContext(this.params);
  }

  /**
   * The state when it is valid and following the chain, else null: after a
   * reorg, or while it lags, the last state set is not the book.
   */
  getLiveState(): DeepReadonly<PoolState> | null {
    return this.isInvalid() || !this.isTracking() ? null : this.getStaleState();
  }

  /** Follows the clones and strategies of `state` from block `afterBlock` on. */
  private watch(addresses: string[], afterBlock: number) {
    const fresh = addresses
      .map(a => a.toLowerCase())
      .filter(a => !this.addressesSubscribed.includes(a));
    if (!fresh.length) return;
    this.addressesSubscribed.push(...fresh);
    if (this.isInitialized) {
      this.dexHelper.blockManager.subscribeToLogs(this, fresh, afterBlock);
    }
  }

  protected processLog(
    state: DeepReadonly<PoolState>,
    log: Readonly<Log>,
  ): DeepReadonly<PoolState> | null {
    const next = cloneState(state as PoolState);
    const ctx = this.context();
    const changed = applyLog(next, log, ctx);
    this.watch(ctx.discovered, log.blockNumber);
    return changed ? next : null;
  }

  /**
   * One update can carry several blocks. A clone or strategy created in one of
   * them has logs in the later ones that the block manager did not fetch: they
   * are fetched on its creation, up to the update's last block (`ahead`), and
   * applied with their blocks, here for a block the update has other logs in,
   * below for the others.
   */
  async update(
    logs: Readonly<Log>[],
    blockHeaders: Readonly<{ [blockNumber: number]: Readonly<BlockHeader> }>,
  ): Promise<void> {
    this.updateEnd = Math.max(
      0,
      ...logs.map(l => l.blockNumber),
      ...Object.keys(blockHeaders).map(Number),
    );
    await super.update(logs, blockHeaders);
    const rest = this.ahead.filter(l => l.blockNumber <= this.updateEnd);
    const state = this.getStaleState();
    if (rest.length && state) {
      const blockNumber = rest[rest.length - 1].blockNumber;
      const next = await this.processBlockLogs(
        state,
        [],
        blockHeaders[blockNumber],
        blockNumber,
      );
      if (next) this.setState(next, blockNumber, 'update_ahead');
    }
  }

  // The logs fetched ahead of a reorged block are not the chain's.
  rollback(blockNumber: number): void {
    this.ahead = this.ahead.filter(l => l.blockNumber <= blockNumber);
    super.rollback(blockNumber);
  }

  // One copy of the state per block, not per log; a log the reducer cannot
  // follow makes it rebuild the state at that block from the chain. The logs
  // fetched ahead for earlier blocks (blocks the update has no other log in)
  // are applied first, each block's state kept at that block: a reorg of this
  // block then rolls back to a state that still holds them.
  protected async processBlockLogs(
    state: DeepReadonly<PoolState>,
    logs: Readonly<Log>[],
    blockHeader?: Readonly<BlockHeader>,
    blockNumber = logs[0].blockNumber,
  ): Promise<DeepReadonly<PoolState> | null> {
    const mine = this.ahead.filter(l => l.blockNumber <= blockNumber);
    this.ahead = this.ahead.filter(l => l.blockNumber > blockNumber);
    const fetchTo = Math.max(blockNumber, this.updateEnd, this.latestBlock());
    try {
      const hash = blockHeader?.hash?.toLowerCase();
      if (
        hash &&
        mine.some(
          l =>
            l.blockNumber === blockNumber &&
            l.blockHash &&
            l.blockHash.toLowerCase() !== hash,
        )
      ) {
        throw new OloStateError('logs fetched ahead are of another block');
      }
      let before = state;
      const earlier = mine.filter(l => l.blockNumber < blockNumber);
      for (let i = 0; i < earlier.length; ) {
        const at = earlier[i].blockNumber;
        let end = i;
        while (end < earlier.length && earlier[end].blockNumber === at) end++;
        const then = cloneState(before as PoolState);
        const changed = await this.applyLogs(
          then,
          this.context(),
          earlier.slice(i, end),
          at,
          fetchTo,
        );
        if (changed) {
          this.setState(then, at, 'update_ahead');
          before = then;
        }
        i = end;
      }
      const next = cloneState(before as PoolState);
      const changed = await this.applyLogs(
        next,
        this.context(),
        mergeSorted(
          mine.filter(l => l.blockNumber === blockNumber),
          [...logs],
        ),
        blockNumber,
        fetchTo,
      );
      return changed ? next : null;
    } catch (e) {
      if (!(e instanceof OloStateError)) throw e;
      this.logger.warn(
        `${this.parentName}: ${e.message} at block ${blockNumber}: rebuilding the state`,
      );
      return this.generateState(blockNumber);
    }
  }

  /** The last block the block manager has processed, 0 where there is none. */
  private latestBlock(): number {
    return this.dexHelper.blockManager?.getLatestBlockNumber?.() ?? 0;
  }

  /**
   * Applies `logs` (sorted) to `state` in order, up to block `toBlock`. A log
   * that creates a clone or a strategy makes it followed: its logs up to
   * `fetchTo` are fetched, those at or before the creating log applied at once
   * (a clone's seats written in its creation, before the factory logs it), the
   * later ones of blocks up to `toBlock` merged at their places, and those of
   * the blocks after it kept (`ahead`). A log is applied once, however many
   * times it is given.
   */
  private async applyLogs(
    state: PoolState,
    ctx: ReduceContext,
    logs: Log[],
    toBlock: number,
    fetchTo = toBlock,
  ): Promise<boolean> {
    let changed = false;
    // the logs that changed the state: one fetched again is not applied again
    const applied = new Set<string>();
    const apply = (l: Log) => {
      const id = `${l.blockNumber}_${l.logIndex}`;
      if (applied.has(id)) return;
      if (applyLog(state, l, ctx)) {
        applied.add(id);
        changed = true;
      }
    };
    for (let i = 0; i < logs.length; i++) {
      const log = logs[i];
      apply(log);
      while (ctx.discovered.length) {
        const fresh = ctx.discovered.splice(0);
        this.watch(fresh, fetchTo);
        const theirs = await this.getLogs(fresh, log.blockNumber, fetchTo);
        const later: Log[] = [];
        const ahead: Log[] = [];
        for (const l of theirs) {
          if (byOrder(l, log) <= 0) apply(l);
          else if (l.blockNumber <= toBlock) later.push(l);
          else ahead.push(l);
        }
        if (later.length) {
          logs.splice(
            i + 1,
            logs.length,
            ...mergeSorted(logs.slice(i + 1), later),
          );
        }
        if (ahead.length) this.ahead = mergeSorted(this.ahead, ahead);
      }
    }
    return changed;
  }

  /**
   * eth_getLogs of several addresses (ethers v5 filters by one), sorted. The
   * addresses go in groups of at most MAX_LOG_ADDRESSES: providers cap how many
   * one request names. At most MAX_LOG_REQUESTS groups are fetched at once.
   */
  private async getLogs(
    addresses: string[],
    fromBlock: number,
    toBlock: number,
  ): Promise<Log[]> {
    const groups: string[][] = [];
    for (let i = 0; i < addresses.length; i += MAX_LOG_ADDRESSES) {
      groups.push(addresses.slice(i, i + MAX_LOG_ADDRESSES));
    }
    const raws: any[][] = [];
    for (let i = 0; i < groups.length; i += MAX_LOG_REQUESTS) {
      raws.push(
        ...(await Promise.all(
          groups.slice(i, i + MAX_LOG_REQUESTS).map(address =>
            (this.dexHelper.provider as any).send('eth_getLogs', [
              {
                address,
                fromBlock: '0x' + fromBlock.toString(16),
                toBlock: '0x' + toBlock.toString(16),
              },
            ]),
          ),
        )),
      );
    }
    return raws
      .flat()
      .filter(l => !l.removed)
      .map(l => ({
        ...l,
        blockNumber: Number(l.blockNumber),
        logIndex: Number(l.logIndex),
        transactionIndex: Number(l.transactionIndex),
      }))
      .sort(byOrder);
  }

  async generateState(
    blockNumber: number | 'latest' = 'latest',
  ): Promise<DeepReadonly<PoolState>> {
    const toBlock =
      blockNumber === 'latest'
        ? await this.dexHelper.provider.getBlockNumber()
        : blockNumber;
    // a state built at `toBlock` holds every log up to it
    this.ahead = this.ahead.filter(l => l.blockNumber > toBlock);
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
    // The replay alone gives the book; the chain check is a second reading of
    // it. A long replay can end after the node stopped serving `toBlock`'s
    // state (one that keeps only recent state): the check then cannot be read,
    // and the replayed state is kept as it is, so that the pool starts, where
    // failing would replay it all again for an older block still.
    try {
      await this.checkWithChain(state, toBlock);
    } catch (e) {
      this.logger.warn(
        `${
          this.parentName
        }: the chain check at block ${toBlock} could not be read (${
          (e as Error).message
        }): the replayed state is kept unchecked`,
      );
    }
    return state;
  }

  /**
   * The published cold-start package, its block's hash checked, the logs after
   * it applied, then every order, market and strategy checked with the chain at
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
    await this.checkFactories(state, toBlock);
    await this.replay(state, pkg.block + 1, toBlock);
    // a market the package lacks or misstates is a package not to use
    await this.checkWithChain(state, toBlock, true);
    this.logger.info(
      `${this.parentName}: cold start from block ${pkg.block} to ${toBlock}`,
    );
    return state;
  }

  /**
   * A package's brokers and strategies are the factories' own, or it is not
   * used (the reducer takes them only from the factories' logs; a package
   * names them itself). A broker is a clone of the BrokerFactory's
   * implementation: the 45 bytes of an EIP-1167 proxy of it, then its owner's
   * 20 (docs/BROKER_HOSTING.md). A strategy is the FlipStrategyFactory's
   * `strategyOf(broker)`. A router FLIPS hop calls a strategy inside the
   * taker's swap, so none but these is ever named.
   */
  private async checkFactories(state: PoolState, blockNumber: number) {
    const brokers = Object.keys(state.clones);
    const strategies = Object.entries(state.strategies);
    if (!brokers.length && !strategies.length) return;
    const address = (r: any) => {
      const [ok, value] = extractSuccessAndValue(r);
      const word = String(value);
      return ok && word.length >= 66
        ? '0x' + word.slice(-40).toLowerCase()
        : undefined;
    };
    const [implementation, ...made] =
      await this.dexHelper.multiWrapper.tryAggregate<string | undefined>(
        false,
        [
          {
            target: this.params.brokerFactory,
            callData: brokerFactoryIface.encodeFunctionData('implementation'),
            decodeFunction: address,
          },
          ...strategies.map(([, s]) => ({
            target: this.params.flipStrategyFactory,
            callData: strategyFactoryIface.encodeFunctionData('strategyOf', [
              s.broker,
            ]),
            decodeFunction: address,
          })),
        ],
        blockNumber,
        this.dexHelper.multiWrapper.defaultBatchSize,
        false,
      );
    if (!implementation.success || !implementation.returnData) {
      throw new ColdStartError('the BrokerFactory implementation unread');
    }
    strategies.forEach(([strategy], i) => {
      if (!made[i].success || made[i].returnData !== strategy) {
        throw new ColdStartError(`strategy ${strategy} is not the factory's`);
      }
    });
    const proxy =
      '0x363d3d373d3d3d363d73' +
      implementation.returnData.slice(2) +
      '5af43d82803e903d91602b57fd5bf3';
    for (let i = 0; i < brokers.length; i += MAX_LOG_REQUESTS) {
      const group = brokers.slice(i, i + MAX_LOG_REQUESTS);
      const codes = await Promise.all(
        group.map(b => this.dexHelper.provider.getCode(b, blockNumber)),
      );
      codes.forEach((code, j) => {
        if (
          code.length !== 2 + 2 * 65 ||
          !code.toLowerCase().startsWith(proxy)
        ) {
          throw new ColdStartError(`broker ${group[j]} is not the factory's`);
        }
      });
    }
  }

  /** The followed contracts' logs of blocks `from` .. `toBlock`, applied to `state` in order. */
  private async replay(state: PoolState, from: number, toBlock: number) {
    const ctx = this.context();
    this.addressesSubscribed = [
      ...new Set([
        ...this.addressesSubscribed,
        ...Object.keys(state.clones),
        ...Object.keys(state.strategies),
      ]),
    ];
    // A provider refuses a range for its size (too many blocks or logs) or
    // for a passing reason (a rate limit, a timeout), and the two cannot be
    // told apart: a refused range is halved after a pause, and doubles again,
    // up to the configured one, once LOG_RANGE_REGROW_AFTER fetches in a row
    // have passed. So a passing error slows a few requests, not the rest of
    // the replay. A single block is tried LOG_SINGLE_BLOCK_RETRIES times more.
    const most = this.params.logsBlockRange;
    let range = most;
    let refused = 0; // in a row
    let refusedSingle = 0; // in a row, at one block
    let passed = 0;
    while (from <= toBlock) {
      const to = Math.min(from + range - 1, toBlock);
      let logs: Log[];
      try {
        logs = await this.getLogs(this.addressesSubscribed, from, to);
      } catch (e) {
        refused++;
        passed = 0;
        if (range <= 1 && ++refusedSingle > LOG_SINGLE_BLOCK_RETRIES) throw e;
        range = Math.max(1, Math.floor(range / 2));
        await new Promise(r =>
          setTimeout(r, this.logRetryDelayMs * Math.min(refused, 8)),
        );
        continue;
      }
      refused = 0;
      refusedSingle = 0;
      if (++passed >= LOG_RANGE_REGROW_AFTER && range < most) {
        range = Math.min(most, range * 2);
        passed = 0;
      }
      await this.applyLogs(state, ctx, logs, to);
      from = to + 1;
    }
  }

  /**
   * Every order and every slot the state holds read from the chain at
   * `blockNumber`, the chain's word kept where they differ; the markets
   * (`marketCount()`, each market's current config word); and each strategy's
   * policy, its clone's pause, its seat there and its pairs and leg records.
   * With `strictMarkets`, a market that differs throws (a cold start falls back
   * to the full replay); otherwise it is logged.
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
      target: string,
      iface: Interface,
      fn: string,
      args: unknown[],
      apply: (result: any) => void,
    ) => {
      calls.push({
        target,
        callData: iface.encodeFunctionData(fn, args),
        decodeFunction: raw,
      });
      checks.push(ret => apply(iface.decodeFunctionResult(fn, ret)));
    };
    const book = (fn: string, args: unknown[], apply: (r: any) => void) =>
      read(this.params.book, oloBookIface, fn, args, apply);

    let mismatches = 0;
    const differs = (what: string) => {
      mismatches++;
      this.logger.debug(`${this.parentName}: ${what} differs from the chain`);
    };
    const marketErrors: string[] = [];
    const markets = Object.values(state.markets);
    book('marketCount', [], r => {
      if (Number(r[0]) !== markets.length) {
        marketErrors.push(
          `${Number(r[0])} markets on chain, ${markets.length} held`,
        );
      }
    });
    for (const market of markets) {
      const ver = market.versions[market.currentVersion];
      book('configOf', [market.marketId], r => {
        if (BigInt(r[0].toString()) !== BigInt(ver.c)) {
          marketErrors.push(`market ${market.marketId} config differs`);
        }
      });
    }
    const marketReads = calls.length;

    for (const market of markets) {
      for (const ver of Object.values(market.versions)) {
        for (const pos of Object.keys(ver.positions)) {
          book('orderWord', [ver.c, pos], r => {
            const order = decodePositionWord(BigInt(r[0].toString()));
            if (!sameOrder(order, ver.positions[pos])) {
              differs(`order ${market.marketId}.${ver.version}.${pos}`);
              if (order) ver.positions[pos] = order;
              else delete ver.positions[pos];
            }
          });
        }
        for (const key of Object.keys(ver.slots)) {
          const [maker, slot] = key.split('_');
          book('batchOf', [ver.c, maker, slot], r => {
            const word = BigInt(r.word.toString());
            const mine = ver.slots[key];
            for (let i = 0; i < 4; i++) {
              const a = JSON.stringify(subOrder(word, i), big);
              if (a !== JSON.stringify(subOrder(mine, i), big)) {
                differs(`slot ${key}`);
                setSlotWord(ver, key, word);
                break;
              }
            }
          });
        }
      }
    }

    for (const [strategy, s] of Object.entries(state.strategies)) {
      read(strategy, strategyIface, 'policy', [], r => {
        const enabled = Boolean(r.p.enabled);
        const min = BigInt(r.p.minEligibleFilled.toString());
        if (enabled !== s.enabled || min !== s.minEligibleFilled) {
          differs(`policy of ${strategy}`);
          s.enabled = enabled;
          s.minEligibleFilled = min;
        }
      });
      const clone = state.clones[s.broker];
      read(s.broker, brokerIface, 'paused', [], r => {
        if (Boolean(r[0]) !== clone.paused) {
          differs(`pause of ${s.broker}`);
          clone.paused = Boolean(r[0]);
        }
      });
      read(s.broker, brokerIface, 'delegateOf', [strategy], r => {
        const mine: Seat | undefined = clone.seats[strategy];
        const seat: Seat = {
          expiry: Number(r.expiry),
          generation: BigInt(r.generation.toString()),
          actions: Number(r.actions),
          allMarkets: Boolean(r.allMarkets),
          retired: !r.active,
          markets: mine?.markets ?? {},
        };
        if (
          !mine ||
          mine.expiry !== seat.expiry ||
          mine.generation !== seat.generation ||
          mine.actions !== seat.actions ||
          mine.allMarkets !== seat.allMarkets ||
          mine.retired !== seat.retired
        ) {
          differs(`seat of ${strategy}`);
          if (!mine || mine.generation !== seat.generation) seat.markets = {};
          clone.seats[strategy] = seat;
        }
      });
      const pairMarkets = new Set(Object.values(s.pairs).map(p => p.marketId));
      for (const marketId of pairMarkets) {
        const seat = clone.seats[strategy];
        if (!seat) continue;
        read(
          s.broker,
          brokerIface,
          'marketAllowed',
          [strategy, seat.generation, marketId],
          r => {
            const now = clone.seats[strategy];
            if (!now || now.generation !== seat.generation) return;
            if (Boolean(r[0]) !== (now.markets[marketId] === true)) {
              differs(`market ${marketId} of ${strategy}'s seat`);
              now.markets[marketId] = Boolean(r[0]);
            }
          },
        );
      }
      for (const [id, pair] of Object.entries(s.pairs)) {
        const c = state.markets[pair.marketId]?.versions[pair.version]?.c;
        if (!c) continue;
        read(strategy, strategyIface, 'pairOf', [c, id], r => {
          const p = r.pair;
          const live = Boolean(r.live);
          const same =
            live &&
            Number(p.bidPos) === pair.bidPos &&
            Number(p.askPos) === pair.askPos &&
            Number(p.bidTick) === pair.bidTick &&
            Number(p.askTick) === pair.askTick;
          if (!same) {
            differs(`pair ${id} of ${strategy}`);
            if (!live) delete s.pairs[id];
            else
              s.pairs[id] = {
                ...pair,
                bidPos: Number(p.bidPos),
                askPos: Number(p.askPos),
                bidTick: Number(p.bidTick),
                askTick: Number(p.askTick),
              };
          }
        });
        for (const pos of [pair.bidPos, pair.askPos]) {
          read(strategy, strategyIface, 'legPairOf', [c, pos], r => {
            const key = bindingKey(strategy, pair.marketId, pair.version, pos);
            const chain = r.bound ? Number(r.pairId) : undefined;
            if (chain !== state.bindings[key]) {
              differs(`leg record ${key}`);
              if (chain === undefined) delete state.bindings[key];
              else state.bindings[key] = chain;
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
      else if (i < marketReads) marketErrors.push('market read failed');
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
        `${this.parentName}: ${mismatches} words differed from the chain at block ${blockNumber} (the chain's kept)`,
      );
    }
  }
}

const big = (_: string, v: unknown) =>
  typeof v === 'bigint' ? v.toString() : v;

const byOrder = (a: Log, b: Log) =>
  a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;

/** Two sorted lists as one; a log in both is kept once. */
function mergeSorted(a: Log[], b: Log[]): Log[] {
  const out: Log[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (j >= b.length) out.push(a[i++]);
    else if (i >= a.length) out.push(b[j++]);
    else {
      const order = byOrder(a[i], b[j]);
      if (order === 0) j++;
      else if (order < 0) out.push(a[i++]);
      else out.push(b[j++]);
    }
  }
  return out;
}
