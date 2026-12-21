import _ from 'lodash';
import { BytesLike } from 'ethers';
import {
  Interface,
  JsonFragment,
  LogDescription,
  Result,
} from '@ethersproject/abi';
import { DeepReadonly } from 'ts-essentials';
import type { FeeConfig } from '@bolt-liquidity-hq/bolt-sdk';
import { Address, BlockHeader, Log, Logger } from '../../types';
import { catchParseLogError } from '../../utils';
import {
  InitializeStateOptions,
  StatefulEventSubscriber,
} from '../../stateful-event-subscriber';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { MultiCallParams } from '../../lib/multi-wrapper';
import { getTopicLogDecoder } from '../../lib/topic-log-decoder';
import LiquidityPoolABI from '../../abi/bolt-liquidity/LiquidityPool.json';
import PriceOracleABI from '../../abi/bolt-liquidity/PriceOracle.json';
import SwapFeesABI from '../../abi/bolt-liquidity/SwapFees.json';
import { pairKey } from './bolt-liquidity-quote';
import {
  BoltLiquidityState,
  DexParams,
  ExposureEntry,
  PoolState,
  PriceData,
} from './types';

const poolIface = new Interface(LiquidityPoolABI as JsonFragment[]);
const oracleIface = new Interface(PriceOracleABI as JsonFragment[]);
const swapFeesIface = new Interface(SwapFeesABI as JsonFragment[]);
// The oracle, SwapFees and the pools are proxies with the same Upgraded event
const upgradedTopic = swapFeesIface.getEventTopic('Upgraded');

type Handler = (
  event: LogDescription,
  state: DeepReadonly<BoltLiquidityState>,
  log: Readonly<Log>,
) => DeepReadonly<BoltLiquidityState> | null;

const toKey = (base: string, quote: string) =>
  pairKey(base.toLowerCase(), quote.toLowerCase());

const toFeeConfig = (config: Result): FeeConfig => ({
  lpRate: config.lpRate.toBigInt(),
  protocolRate: config.protocolRate.toBigInt(),
  dynamicFee: {
    minRate: config.dynamicFee.minRate.toBigInt(),
    maxRate: config.dynamicFee.maxRate.toBigInt(),
    rampDepletion: config.dynamicFee.rampDepletion.toBigInt(),
  },
});

const call = (
  target: Address,
  iface: Interface,
  method: string,
  args: unknown[] = [],
): MultiCallParams<Result> => ({
  target,
  callData: iface.encodeFunctionData(method, args),
  decodeFunction: data => iface.decodeFunctionResult(method, data as BytesLike),
});

export class BoltLiquidityEventPool extends StatefulEventSubscriber<BoltLiquidityState> {
  private readonly handlers: Record<string, Handler>;

  constructor(
    parentName: string,
    protected dexHelper: IDexHelper,
    logger: Logger,
    private readonly config: DexParams,
  ) {
    super(parentName, 'state', dexHelper, logger);
    this.addressesSubscribed = [
      config.oracle,
      config.swapFees,
      ...config.pools,
    ];

    this.handlers = {
      PriceUpdated: ({ args }, state) => ({
        ...state,
        prices: {
          ...state.prices,
          [toKey(args.base, args.quote)]: {
            bid: args.bid.toBigInt(),
            ask: args.ask.toBigInt(),
            expiryTimeMs: args.expiryTimeMs.toBigInt(),
          },
        },
      }),
      AssetPairRemoved: ({ args }, state) => ({
        ...state,
        prices: _.omit(state.prices, toKey(args.base, args.quote)),
      }),

      PoolFeeConfigAdded: ({ args }, state) =>
        this.setFeeConfig(state, args, toFeeConfig(args.config)),
      PoolFeeConfigUpdated: ({ args }, state) =>
        this.setFeeConfig(state, args, toFeeConfig(args.config)),
      PoolFeeConfigRemoved: ({ args }, state) =>
        this.setFeeConfig(state, args, null),
      ExposureUpdated: ({ args }, state) => {
        const live: bigint = args.liveExposure.toBigInt();
        const hedgedExposure: bigint = args.hedgedExposure.toBigInt();
        return this.setExposure(state, args, {
          swapExposure: live - hedgedExposure,
          hedgedExposure,
        });
      },
      SwapExposureMoved: ({ args }, state) => {
        const live: bigint = args.liveExposure.toBigInt();
        const swapExposure: bigint = args.swapExposure.toBigInt();
        return this.setExposure(state, args, {
          swapExposure,
          hedgedExposure: live - swapExposure,
        });
      },
      ExposureRemoved: ({ args }, state) => ({
        ...state,
        exposures: _.omit(state.exposures, toKey(args.base, args.quote)),
      }),

      SwapExecuted: ({ args }, state, log) =>
        this.updatePool(state, log, () => ({
          baseReserve: args.baseReserve.toBigInt(),
        })),
      Deposited: ({ args }, state, log) =>
        this.updatePool(state, log, () => ({
          baseReserve: args.baseReserve.toBigInt(),
          baseDeposited: args.baseDeposited.toBigInt(),
        })),
      // withdraw takes no amount and always empties the token's whole reserve
      Withdrawn: ({ args }, state, log) =>
        this.updatePool(state, log, pool =>
          args.token.toLowerCase() === pool.baseToken
            ? { baseReserve: 0n, baseDeposited: 0n }
            : null,
        ),
      QuoteTokenAdded: ({ args }, state, log) =>
        this.updatePool(state, log, pool => ({
          quoteTokens: _.union(pool.quoteTokens, [
            args.quoteToken.toLowerCase(),
          ]),
        })),
      QuoteTokenRemoved: ({ args }, state, log) =>
        this.updatePool(state, log, pool => {
          // The pool's EnumerableSet moves its last token into the removed
          // one's place, so getQuoteTokens comes back in that order
          const quoteTokens = [...pool.quoteTokens];
          const index = quoteTokens.indexOf(args.quoteToken.toLowerCase());
          if (index === -1) return null;
          quoteTokens[index] = quoteTokens[quoteTokens.length - 1];
          quoteTokens.pop();
          return { quoteTokens };
        }),
      OracleUpdated: ({ args }, state, log) =>
        this.updatePool(state, log, () => ({
          oracle: args.newOracle.toLowerCase(),
        })),
      SwapFeesUpdated: ({ args }, state, log) =>
        this.updatePool(state, log, () => ({
          swapFees: args.newSwapFees.toLowerCase(),
        })),
      BlacklistAdded: ({ args }, state, log) =>
        args.account.toLowerCase() === config.router
          ? this.updatePool(state, log, () => ({ routerBlacklisted: true }))
          : null,
      BlacklistRemoved: ({ args }, state, log) =>
        args.account.toLowerCase() === config.router
          ? this.updatePool(state, log, () => ({ routerBlacklisted: false }))
          : null,
    };
  }

  // An upgrade can change state without the events handled here, so a block
  // with one is read from the chain again, which also covers its other logs
  protected async processBlockLogs(
    state: DeepReadonly<BoltLiquidityState>,
    logs: Readonly<Log>[],
    blockHeader: Readonly<BlockHeader>,
  ): Promise<DeepReadonly<BoltLiquidityState> | null> {
    if (!logs.some(log => log.topics[0] === upgradedTopic)) {
      return super.processBlockLogs(state, logs, blockHeader);
    }
    const after = await this.generateState(logs[0].blockNumber);
    this.config.pools.forEach(pool => this.warnIfUnquoted(pool, after, state));
    return after;
  }

  protected processLog(
    state: DeepReadonly<BoltLiquidityState>,
    log: Readonly<Log>,
  ): DeepReadonly<BoltLiquidityState> | null {
    try {
      const event = getTopicLogDecoder(this.ifaceOf(log.address)).decode(log);
      return this.handlers[event.name]?.(event, state, log) ?? null;
    } catch (e) {
      catchParseLogError(e, this.logger);
    }
    return null;
  }

  // Not in generateState: the pool tracker calls it on every cycle
  async initialize(
    blockNumber: number,
    options?: InitializeStateOptions<BoltLiquidityState>,
  ) {
    await super.initialize(blockNumber, options);
    const state = this.getStaleState();
    if (state) {
      this.config.pools.forEach(pool => this.warnIfUnquoted(pool, state, null));
    }
  }

  async generateState(
    blockNumber: number | 'latest' = 'latest',
  ): Promise<DeepReadonly<BoltLiquidityState>> {
    // The fee configs take a second round of reads, which has to see the
    // block of the first
    const block =
      blockNumber === 'latest'
        ? await this.dexHelper.provider.getBlockNumber()
        : blockNumber;
    const { oracle, swapFees, router, pools } = this.config;
    const poolCalls = (pool: Address) => [
      call(pool, poolIface, 'getConfig'),
      call(pool, poolIface, 'getQuoteTokens'),
      call(pool, poolIface, 'getBaseReserve'),
      call(pool, poolIface, 'getBaseDeposited'),
      call(pool, poolIface, 'isBlacklisted', [router]),
    ];
    const perPool = pools.map(poolCalls);
    const [pricesResult, exposuresResult, feeConfigKeysResult, ...poolResults] =
      await this.aggregate(
        [
          call(oracle, oracleIface, 'getAllPrices'),
          call(swapFees, swapFeesIface, 'getAllExposures'),
          call(swapFees, swapFeesIface, 'getAllPoolFeeConfigs'),
          ...perPool.flat(),
        ],
        block,
      );

    const prices: Record<string, PriceData> = {};
    for (const { pair, bid, ask, expiryTimeMs } of pricesResult[0]) {
      // A registered pair that was never posted reads as zeros
      if (bid.isZero() || ask.isZero()) continue;
      prices[toKey(pair.base.addr, pair.quote.addr)] = {
        bid: bid.toBigInt(),
        ask: ask.toBigInt(),
        expiryTimeMs: expiryTimeMs.toBigInt(),
      };
    }

    const exposures: Record<string, ExposureEntry> = {};
    for (const { base, quote, entry } of exposuresResult[0]) {
      exposures[toKey(base, quote)] = {
        swapExposure: entry.swapExposure.toBigInt(),
        hedgedExposure: entry.hedgedExposure.toBigInt(),
      };
    }

    const feeConfigKeys = (feeConfigKeysResult[0] as Result[])
      .map(({ pool, quote }) => ({
        pool: pool.toLowerCase(),
        quote: quote.toLowerCase(),
      }))
      .filter(({ pool }) => pools.includes(pool));
    const feeConfigResults = await this.aggregate(
      feeConfigKeys.map(({ pool, quote }) =>
        call(swapFees, swapFeesIface, 'getPoolFeeConfig', [pool, quote]),
      ),
      block,
    );
    const feeConfigs: Record<string, FeeConfig> = {};
    feeConfigKeys.forEach(({ pool, quote }, i) => {
      feeConfigs[pairKey(pool, quote)] = toFeeConfig(feeConfigResults[i][0]);
    });

    const poolStates: Record<Address, PoolState> = {};
    _.chunk(poolResults, perPool[0].length).forEach((poolResult, i) => {
      const [
        [config],
        [quoteTokens],
        [baseReserve],
        [baseDeposited],
        [routerBlacklisted],
      ] = poolResult;
      poolStates[pools[i]] = {
        baseToken: config.baseToken.toLowerCase(),
        oracle: config.oracleAddress.toLowerCase(),
        swapFees: config.swapFeesAddress.toLowerCase(),
        quoteTokens: quoteTokens.map((token: string) => token.toLowerCase()),
        baseReserve: baseReserve.toBigInt(),
        baseDeposited: baseDeposited.toBigInt(),
        routerBlacklisted,
      };
    });

    return { prices, exposures, feeConfigs, pools: poolStates };
  }

  // tryAggregate rather than multiWrapper.aggregate, so that a failed call
  // names its contract
  private async aggregate(
    calls: MultiCallParams<Result>[],
    blockNumber: number,
  ): Promise<Result[]> {
    const results = await this.dexHelper.multiWrapper.tryAggregate(
      false,
      calls,
      blockNumber,
      this.dexHelper.multiWrapper.defaultBatchSize,
      false,
    );
    return results.map(({ success, returnData }, i) => {
      if (!success) {
        throw new Error(
          `${this.parentName}: call to ${calls[i].target} failed at block ${blockNumber}`,
        );
      }
      return returnData;
    });
  }

  quotedTokens(
    state: DeepReadonly<BoltLiquidityState>,
    pool: Address,
  ): Address[] {
    return this.quoting(state, pool).quoted;
  }

  private warnIfUnquoted(
    pool: Address,
    after: DeepReadonly<BoltLiquidityState>,
    before: DeepReadonly<BoltLiquidityState> | null,
  ) {
    const known = before ? this.quoting(before, pool).reasons : [];
    for (const reason of _.difference(
      this.quoting(after, pool).reasons,
      known,
    )) {
      this.logger.warn(`${this.parentName}: ${reason}`);
    }
  }

  private quoting(
    state: DeepReadonly<BoltLiquidityState>,
    pool: Address,
  ): { quoted: Address[]; reasons: string[] } {
    const { oracle, swapFees, routerBlacklisted, quoteTokens } =
      state.pools[pool];
    const [quoted, missing] = _.partition(
      quoteTokens,
      quote => pairKey(pool, quote) in state.feeConfigs,
    );
    const blocked = (reason: string) => ({
      quoted: [],
      reasons: [`pool ${pool} is not quoted: ${reason}`],
    });
    if (oracle !== this.config.oracle) {
      return blocked(`its oracle is now ${oracle}`);
    }
    if (swapFees !== this.config.swapFees) {
      return blocked(`its swap fees contract is now ${swapFees}`);
    }
    if (routerBlacklisted) {
      return blocked(`it blacklists the router ${this.config.router}`);
    }
    if (!quoteTokens.length) {
      return blocked('it has no quote tokens');
    }
    if (!quoted.length) {
      return blocked(
        `none of its quote tokens has a fee config in SwapFees ${this.config.swapFees}`,
      );
    }
    return {
      quoted,
      reasons: missing.map(
        quote =>
          `pool ${pool} is not quoted for ${quote}: it has no fee config in SwapFees ${this.config.swapFees}`,
      ),
    };
  }

  private ifaceOf(address: Address): Interface {
    const contract = address.toLowerCase();
    if (contract === this.config.oracle) return oracleIface;
    if (contract === this.config.swapFees) return swapFeesIface;
    return poolIface;
  }

  private updatePool(
    state: DeepReadonly<BoltLiquidityState>,
    log: Readonly<Log>,
    update: (pool: DeepReadonly<PoolState>) => Partial<PoolState> | null,
  ): DeepReadonly<BoltLiquidityState> | null {
    const pool = log.address.toLowerCase();
    const changes = update(state.pools[pool]);
    if (!changes) return null;
    const after = {
      ...state,
      pools: { ...state.pools, [pool]: { ...state.pools[pool], ...changes } },
    };
    this.warnIfUnquoted(pool, after, state);
    return after;
  }

  private setFeeConfig(
    state: DeepReadonly<BoltLiquidityState>,
    args: Result,
    config: FeeConfig | null,
  ): DeepReadonly<BoltLiquidityState> | null {
    const pool = args.pool.toLowerCase();
    if (!this.config.pools.includes(pool)) return null;
    const key = toKey(pool, args.quote);
    const after = {
      ...state,
      feeConfigs: config
        ? { ...state.feeConfigs, [key]: config }
        : _.omit(state.feeConfigs, key),
    };
    this.warnIfUnquoted(pool, after, state);
    return after;
  }

  private setExposure(
    state: DeepReadonly<BoltLiquidityState>,
    args: Result,
    entry: ExposureEntry,
  ): DeepReadonly<BoltLiquidityState> {
    return {
      ...state,
      exposures: {
        ...state.exposures,
        [toKey(args.base, args.quote)]: entry,
      },
    };
  }
}
