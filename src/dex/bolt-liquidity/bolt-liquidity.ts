import _ from 'lodash';
import { DeepReadonly } from 'ts-essentials';
import { Interface, JsonFragment } from '@ethersproject/abi';
import {
  Token,
  Address,
  ExchangePrices,
  PoolPrices,
  AdapterExchangeParam,
  PoolLiquidity,
  PoolReserves,
  Logger,
  NumberAsString,
  DexExchangeParam,
} from '../../types';
import { SwapSide, Network, NO_USD_LIQUIDITY } from '../../constants';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import { getBigIntPow, getDexKeysWithNetwork } from '../../utils';
import { IDex } from '../idex';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { SimpleExchange } from '../simple-exchange';
import { extractReturnAmountPosition } from '../../executor/utils';
import { uint8ToNumber } from '../../lib/decoders';
import {
  directionalReserves,
  PoolReservesNotReadyError,
} from '../../lib/pools-storage/reserves';
import ERC20ABI from '../../abi/erc20.json';
import BoltRouterABI from '../../abi/bolt-liquidity/BoltRouter.json';
import { BoltLiquidityConfig } from './config';
import { BoltLiquidityEventPool } from './bolt-liquidity-pool';
import { withQuote } from './bolt-liquidity-quote';
import { BoltLiquidityData, BoltLiquidityState, DexParams } from './types';

// The router call used 160k to 175k gas inside Augustus V6 on a fork
const BOLT_LIQUIDITY_GAS_COST = 175_000;

const routerIface = new Interface(BoltRouterABI as JsonFragment[]);
const erc20Iface = new Interface(ERC20ABI as JsonFragment[]);

type PoolReserveUSD = {
  pool: Address;
  baseToken: Address;
  quoteTokens: readonly Address[];
  reserveUSD: number;
};

export class BoltLiquidity
  extends SimpleExchange
  implements IDex<BoltLiquidityData>
{
  readonly hasConstantPriceLargeAmounts = false;
  readonly needWrapNative = true;
  readonly isFeeOnTransferSupported = false;

  public static dexKeysWithNetwork: { key: string; networks: Network[] }[] =
    getDexKeysWithNetwork(BoltLiquidityConfig);

  readonly config: DexParams;
  readonly eventPool: BoltLiquidityEventPool;
  logger: Logger;

  private poolReservesUSD: PoolReserveUSD[] = [];
  private decimals: Record<Address, number> = {};

  constructor(
    readonly network: Network,
    readonly dexKey: string,
    readonly dexHelper: IDexHelper,
    { oracle, swapFees, router, pools }: DexParams = BoltLiquidityConfig[
      dexKey
    ][network],
  ) {
    super(dexHelper, dexKey);
    this.config = {
      oracle: oracle.toLowerCase(),
      swapFees: swapFees.toLowerCase(),
      router: router.toLowerCase(),
      pools: pools.map(pool => pool.toLowerCase()),
    };
    this.logger = dexHelper.getLogger(dexKey);
    this.eventPool = new BoltLiquidityEventPool(
      dexKey,
      dexHelper,
      this.logger,
      this.config,
    );
  }

  async initializePricing(blockNumber: number) {
    await this.eventPool.initialize(blockNumber);
  }

  getAdapters(): null {
    return null;
  }

  async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    side: SwapSide,
    blockNumber: number,
  ): Promise<string[]> {
    if (side === SwapSide.BUY) return [];
    const state = this.eventPool.getState(blockNumber);
    if (!state) return [];
    return this.poolsSelling(state, srcToken, destToken).map(pool =>
      this.poolIdentifier(pool),
    );
  }

  // Swaps are exact-in only, so there is no BUY side
  async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<null | ExchangePrices<BoltLiquidityData>> {
    if (side === SwapSide.BUY) return null;
    const state = this.eventPool.getState(blockNumber);
    if (!state) return null;

    const pools = this.poolsSelling(state, srcToken, destToken).filter(
      pool => !limitPools || limitPools.includes(this.poolIdentifier(pool)),
    );
    if (!pools.length) return null;

    const quoteToken = this.wrap(srcToken.address);
    const unitAmount = getBigIntPow(srcToken.decimals);
    const poolPrices = withQuote(state, Date.now(), quote =>
      pools.map(pool => {
        const quotePool = (amount: bigint) => quote(pool, quoteToken, amount);
        return {
          prices: amounts.map(quotePool),
          unit: quotePool(unitAmount),
          data: { pool },
          poolIdentifiers: [this.poolIdentifier(pool)],
          exchange: this.dexKey,
          gasCost: BOLT_LIQUIDITY_GAS_COST,
          poolAddresses: [pool],
        };
      }),
    ).filter(({ prices }) => prices.some(price => price > 0n));

    return poolPrices.length ? poolPrices : null;
  }

  getCalldataGasCost(
    poolPrices: PoolPrices<BoltLiquidityData>,
  ): number | number[] {
    return (
      CALLDATA_GAS_COST.FUNCTION_SELECTOR +
      CALLDATA_GAS_COST.ADDRESS * 3 + // pool, quoteToken, recipient
      CALLDATA_GAS_COST.AMOUNT + // quoteIn
      CALLDATA_GAS_COST.wordNonZeroBytes(1) // minBaseOut
    );
  }

  // Augustus V5 is not supported: getAdapters returns null, so no V5 route
  // asks for this
  getAdapterParam(): AdapterExchangeParam {
    return { targetExchange: '0x', payload: '0x', networkFee: '0' };
  }

  // Augustus checks the slippage on the whole route, so the pool's own
  // minimum output is left at 1
  getDexParam(
    srcToken: Address,
    destToken: Address,
    srcAmount: NumberAsString,
    destAmount: NumberAsString,
    recipient: Address,
    data: BoltLiquidityData,
    side: SwapSide,
  ): DexExchangeParam {
    if (side === SwapSide.BUY) {
      throw new Error(`${this.dexKey}: BUY is not supported`);
    }
    const exchangeData = routerIface.encodeFunctionData('swapBuy', [
      data.pool,
      this.wrap(srcToken),
      srcAmount,
      '1',
      recipient,
    ]);
    return {
      needWrapNative: this.needWrapNative,
      dexFuncHasRecipient: true,
      exchangeData,
      targetExchange: this.config.router,
      returnAmountPos: extractReturnAmountPosition(
        routerIface,
        'swapBuy',
        'baseOut',
      ),
    };
  }

  // Runs without initializePricing, so it reads the state over RPC
  async updatePoolState(): Promise<void> {
    const state = await this.eventPool.generateState();
    const pools = this.config.pools
      .map(pool => ({
        pool,
        ...state.pools[pool],
        quoteTokens: this.eventPool.quotedTokens(state, pool),
      }))
      .filter(({ quoteTokens }) => quoteTokens.length);

    const tokens = _.uniq(
      pools.flatMap(({ baseToken, quoteTokens }) => [
        baseToken,
        ...quoteTokens,
      ]),
    ).filter(token => !(token in this.decimals));
    if (tokens.length) {
      const decimals = await this.dexHelper.multiWrapper.aggregate(
        tokens.map(token => ({
          target: token,
          callData: erc20Iface.encodeFunctionData('decimals'),
          decodeFunction: uint8ToNumber,
        })),
      );
      tokens.forEach((token, i) => (this.decimals[token] = decimals[i]));
    }

    const reservesUSD = await this.dexHelper.getUsdTokenAmounts(
      pools.map(({ baseToken, baseReserve }) => [baseToken, baseReserve]),
    );
    this.poolReservesUSD = pools.map(({ pool, baseToken, quoteTokens }, i) => ({
      pool,
      baseToken,
      quoteTokens,
      reserveUSD: reservesUSD[i],
    }));
  }

  // A pool only sells its base token, so its liquidity runs one way: from
  // each quote token to the base token
  async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    const token = this.wrap(tokenAddress);
    const connector = (address: Address, liquidityUSD: number) => ({
      address,
      decimals: this.decimals[address],
      liquidityUSD,
    });

    return this.poolReservesUSD
      .flatMap(({ pool, baseToken, quoteTokens, reserveUSD }) => {
        if (baseToken === token) {
          return {
            exchange: this.dexKey,
            address: pool,
            connectorTokens: quoteTokens.map(quote =>
              connector(quote, reserveUSD),
            ),
            liquidityUSD: NO_USD_LIQUIDITY,
          };
        }
        if (quoteTokens.includes(token)) {
          return {
            exchange: this.dexKey,
            address: pool,
            connectorTokens: [connector(baseToken, NO_USD_LIQUIDITY)],
            liquidityUSD: reserveUSD,
          };
        }
        return [];
      })
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  getPoolReserves(): PoolReserves[] {
    const state = this.eventPool.isInvalid()
      ? null
      : this.eventPool.getStaleState();
    if (!state) throw new PoolReservesNotReadyError(this.dexKey, 'no state');
    return this.config.pools.flatMap(pool => {
      const quoteTokens = this.eventPool.quotedTokens(state, pool);
      if (!quoteTokens.length) return [];
      const { baseToken, baseReserve } = state.pools[pool];
      return {
        dex: this.dexKey,
        id: pool,
        address: pool,
        reserves: directionalReserves(
          quoteTokens.map(quote => ({
            src: quote,
            dest: baseToken,
            capacity: baseReserve,
          })),
        ),
      };
    });
  }

  private wrap(token: Address): Address {
    return this.dexHelper.config.wrapETH(token).toLowerCase();
  }

  private poolIdentifier(pool: Address): string {
    return `${this.dexKey}_${pool}`.toLowerCase();
  }

  private poolsSelling(
    state: DeepReadonly<BoltLiquidityState>,
    srcToken: Token,
    destToken: Token,
  ): Address[] {
    const quoteToken = this.wrap(srcToken.address);
    const baseToken = this.wrap(destToken.address);
    return this.config.pools.filter(
      pool =>
        state.pools[pool].baseToken === baseToken &&
        this.eventPool.quotedTokens(state, pool).includes(quoteToken),
    );
  }
}
