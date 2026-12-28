import { Network, SwapSide } from '../../constants';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { extractReturnAmountPosition } from '../../executor/utils';
import {
  AdapterExchangeParam,
  Address,
  DexExchangeParam,
  ExchangePrices,
  NumberAsString,
  PoolLiquidity,
  SimpleExchangeParam,
  Token,
} from '../../types';
import { getBigIntPow, getDexKeysWithNetwork } from '../../utils';
import { IDex } from '../idex';
import { SimpleExchange } from '../simple-exchange';
import {
  BaibaiV2QuoteError,
  maxIn,
  prepareQuote,
  quoteFill,
} from './baibai-v2-math';
import {
  discoverPools,
  fetchPoolState,
  vaultInterface,
} from './baibai-v2-pool';
import { BaibaiV2Config, DEFAULT_EXECUTION_LAG_BLOCKS } from './config';
import { BAIBAI_V2_GAS_COST } from './constants';
import { BaibaiV2Data, DexParams, Pool } from './types';

type Snapshot = {
  pools: Promise<Pool[]>;
  states: Map<string, ReturnType<typeof fetchPoolState>>;
};
type PoolState = NonNullable<Awaited<ReturnType<typeof fetchPoolState>>>;

export class BaibaiV2 extends SimpleExchange implements IDex<BaibaiV2Data> {
  readonly hasConstantPriceLargeAmounts = false;
  readonly needWrapNative = true;
  readonly isStatePollingDex = true;

  static readonly dexKeysWithNetwork = getDexKeysWithNetwork(BaibaiV2Config);

  private readonly logger;
  private readonly executors: Set<Address>;
  private readonly callers: Address[];
  private readonly executionLagBlocks: bigint;
  private readonly assumedTipWei: bigint;
  private readonly snapshots = new Map<number, Snapshot>();

  constructor(
    network: Network,
    dexKey: string,
    dexHelper: IDexHelper,
    private readonly config: DexParams = BaibaiV2Config[dexKey][network],
  ) {
    super(dexHelper, dexKey);
    const lag = config.executionLagBlocks ?? DEFAULT_EXECUTION_LAG_BLOCKS;
    if (!Number.isSafeInteger(lag) || lag < 0 || lag > 0xffff_ffff)
      throw new Error(`${dexKey}: invalid execution lag in blocks`);
    this.executionLagBlocks = BigInt(lag);
    const tip = config.assumedTipWei ?? 0n;
    if (tip < 0n) throw new Error(`${dexKey}: invalid assumed tip`);
    this.assumedTipWei = tip;
    this.logger = dexHelper.getLogger(`${dexKey}-${network}`);
    this.executors = new Set(
      Object.values(dexHelper.config.data.executorsAddresses ?? {}).map(a =>
        a.toLowerCase(),
      ),
    );
    this.callers = [
      ...new Set(
        [...this.executors, this.augustusAddress.toLowerCase()].filter(
          a => a && BigInt(a) !== 0n,
        ),
      ),
    ];
  }

  // QuoteStore updates have no logs. Poll by block as in V1, and use the same
  // snapshot for discovery, quote words, balances, and all fee reads.
  private snapshot(block: number): Snapshot {
    const cached = this.snapshots.get(block);
    if (cached) return cached;

    const pools = discoverPools(
      this.dexHelper,
      this.dexKey,
      this.config.router,
      this.config.bases,
      block,
    );
    const next: Snapshot = { pools, states: new Map() };
    this.snapshots.set(block, next);
    pools.catch(() => {
      if (this.snapshots.get(block) === next) this.snapshots.delete(block);
    });
    if (this.snapshots.size > 8) {
      this.snapshots.delete(this.snapshots.keys().next().value!);
    }
    return next;
  }

  private getState(pool: Pool, block: number, { states }: Snapshot) {
    const cached = states.get(pool.id);
    if (cached) return cached;
    const pending = fetchPoolState(this.dexHelper, pool, this.callers, block);
    states.set(pool.id, pending);
    pending.catch(() => states.delete(pool.id));
    return pending;
  }

  async initializePricing(blockNumber: number): Promise<void> {
    await this.snapshot(blockNumber).pools;
  }

  private token(address: Address): Address {
    return this.dexHelper.config.wrapETH(address).toLowerCase();
  }

  private async matchingPools(snapshot: Snapshot, src: Address, dest: Address) {
    return (await snapshot.pools).filter(
      ({ base, quote }) =>
        (src === base && dest === quote) || (src === quote && dest === base),
    );
  }

  async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    side: SwapSide,
    blockNumber: number,
  ): Promise<string[]> {
    if (side !== SwapSide.SELL) return [];
    const pools = await this.matchingPools(
      this.snapshot(blockNumber),
      this.token(srcToken.address),
      this.token(destToken.address),
    );
    return pools.map(pool => pool.id);
  }

  private quotePool(
    { state, minSurcharge, maxSurcharge }: PoolState,
    buy: boolean,
    block: number,
  ) {
    const low = prepareQuote(state, buy, BigInt(block), minSurcharge, 0n);
    const high = prepareQuote(
      state,
      buy,
      BigInt(block) + this.executionLagBlocks,
      maxSurcharge,
      this.assumedTipWei,
    );
    return {
      low,
      price: (amount: bigint): bigint => {
        if (amount === 0n) return 0n;
        try {
          // The smallest fee gives the largest net output and can breach a
          // bucket, balance or curve limit. The largest fee gives our output.
          if (low.totalFeePips !== high.totalFeePips) quoteFill(low, amount);
          return quoteFill(high, amount).amountOut;
        } catch (error) {
          if (error instanceof BaibaiV2QuoteError) return 0n;
          throw error;
        }
      },
    };
  }

  async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<ExchangePrices<BaibaiV2Data> | null> {
    if (side !== SwapSide.SELL) return null;
    const src = this.token(srcToken.address);
    const snapshot = this.snapshot(blockNumber);
    const pools = (
      await this.matchingPools(snapshot, src, this.token(destToken.address))
    ).filter(pool => !limitPools || limitPools.includes(pool.id));
    const results = await Promise.all(
      pools.map(async pool => {
        try {
          const state = await this.getState(pool, blockNumber, snapshot);
          if (!state) return null;
          const { price } = this.quotePool(
            state,
            src === pool.quote,
            blockNumber,
          );
          const prices = amounts.map(price);
          if (prices.every(amount => amount === 0n)) return null;
          return {
            unit: price(getBigIntPow(srcToken.decimals)),
            prices,
            gasCost: BAIBAI_V2_GAS_COST,
            exchange: this.dexKey,
            poolIdentifiers: [pool.id],
            poolAddresses: [pool.vault],
            data: { vault: pool.vault, base: pool.base },
          };
        } catch (error) {
          if (!(error instanceof BaibaiV2QuoteError))
            this.logger.error('BaibaiV2 pricing failed', pool.id, error);
          return null;
        }
      }),
    );
    const quotes = results.filter(quote => quote !== null);
    return quotes.length ? quotes : null;
  }

  async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    if (limit <= 0) return [];
    const token = this.token(tokenAddress);
    const block = await this.dexHelper.web3Provider.eth.getBlockNumber();
    const snapshot = this.snapshot(block);
    const pools = (await snapshot.pools).filter(
      pool => token === pool.base || token === pool.quote,
    );

    const results = await Promise.all(
      pools.map(async pool => {
        const state = await this.getState(pool, block, snapshot);
        if (!state) return null;
        const { baseDecimals, quoteDecimals } = state.state.config;
        const base = { address: pool.base, decimals: baseDecimals };
        const quote = { address: pool.quote, decimals: quoteDecimals };
        const buy = token === pool.quote;
        const [input, output] = buy ? [quote, base] : [base, quote];

        const liquidity = async (buyBase: boolean, outputToken: Token) => {
          try {
            const { low, price } = this.quotePool(state, buyBase, block);
            const amount = price(maxIn(low));
            return amount > 0n
              ? await this.dexHelper.getTokenUSDPrice(outputToken, amount)
              : 0;
          } catch (error) {
            if (error instanceof BaibaiV2QuoteError) return 0;
            throw error;
          }
        };
        const liquidityUSD = await liquidity(buy, output);
        if (liquidityUSD <= 0) return null;
        return {
          exchange: this.dexKey,
          address: pool.vault,
          poolIdentifier: pool.id,
          liquidityUSD,
          connectorTokens: [
            { ...output, liquidityUSD: await liquidity(!buy, input) },
          ],
        };
      }),
    );
    return results
      .filter(pool => pool !== null)
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  getCalldataGasCost(): number {
    return (
      CALLDATA_GAS_COST.DEX_OVERHEAD +
      CALLDATA_GAS_COST.ADDRESS * 3 +
      CALLDATA_GAS_COST.AMOUNT * 2
    );
  }

  getAdapters(): null {
    return null;
  }

  getAdapterParam(): AdapterExchangeParam {
    throw new Error(`${this.dexKey}: no deployed V5 multiSwap adapter`);
  }

  private encodeSwap(
    tokenIn: Address,
    amountIn: NumberAsString,
    recipient: Address,
    data: BaibaiV2Data,
    side: SwapSide,
  ): string {
    if (side !== SwapSide.SELL)
      throw new Error(`${this.dexKey}: BUY not supported`);
    // The Augustus route enforces the aggregate minimum.
    return vaultInterface.encodeFunctionData('swap', [
      data.base,
      tokenIn,
      amountIn,
      '1',
      recipient,
    ]);
  }

  async getSimpleParam(
    srcToken: Address,
    destToken: Address,
    srcAmount: NumberAsString,
    destAmount: NumberAsString,
    data: BaibaiV2Data,
    side: SwapSide,
  ): Promise<SimpleExchangeParam> {
    const tokenIn = this.token(srcToken);
    return this.buildSimpleParamWithoutWETHConversion(
      tokenIn,
      srcAmount,
      this.token(destToken),
      destAmount,
      this.encodeSwap(tokenIn, srcAmount, this.augustusAddress, data, side),
      data.vault,
    );
  }

  getDexParam(
    srcToken: Address,
    _destToken: Address,
    srcAmount: NumberAsString,
    _destAmount: NumberAsString,
    recipient: Address,
    data: BaibaiV2Data,
    side: SwapSide,
    executorAddress?: Address,
  ): DexExchangeParam {
    if (executorAddress && !this.executors.has(executorAddress.toLowerCase())) {
      throw new Error(`${this.dexKey}: unknown executor ${executorAddress}`);
    }
    return {
      needWrapNative: this.needWrapNative,
      dexFuncHasRecipient: true,
      exchangeData: this.encodeSwap(
        this.token(srcToken),
        srcAmount,
        recipient,
        data,
        side,
      ),
      targetExchange: data.vault,
      returnAmountPos: extractReturnAmountPosition(
        vaultInterface,
        'swap',
        'amountOut',
      ),
    };
  }

  releaseResources(): void {
    this.snapshots.clear();
  }
}
