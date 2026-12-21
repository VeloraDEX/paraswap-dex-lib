import { DeepReadonly } from 'ts-essentials';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import { ETHER_ADDRESS, Network, SwapSide } from '../../constants';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { uint8ToNumber } from '../../lib/decoders';
import { directionalReserves } from '../../lib/pools-storage';
import { PoolReservesNotReadyError } from '../../lib/pools-storage/reserves';
import { erc20Iface } from '../../lib/tokens/utils';
import {
  AdapterExchangeParam,
  Address,
  DexExchangeParam,
  ExchangePrices,
  Logger,
  NumberAsString,
  PoolLiquidity,
  PoolPrices,
  PoolReserves,
  Token,
} from '../../types';
import { getBigIntPow, getDexKeysWithNetwork, isETHAddress } from '../../utils';
import { IDex } from '../idex';
import { SimpleExchange } from '../simple-exchange';
import { bookKey, getQuoteLevels, quoteTake, takeWindow } from './book';
import {
  EKUBO_LIMIT_ORDERS_CONFIG,
  LIMIT_ORDERS_ADDRESS,
  YUL_ROUTER_ADDRESS,
} from './config';
import { EkuboLimitOrdersBooks } from './ekubo-limit-orders-books';
import { takeGasCost } from './gas';
import { encodeTakeRoute, ROUTE_AMOUNT_OFFSET } from './route';
import { BookState, EkuboLimitOrdersData, LimitOrdersState } from './types';

const NATIVE_TOKEN_ADDRESS = '0x0000000000000000000000000000000000000000';

const toEkuboAddress = (address: Address) =>
  isETHAddress(address) ? NATIVE_TOKEN_ADDRESS : address.toLowerCase();

const toParaSwapAddress = (address: Address) =>
  address === NATIVE_TOKEN_ADDRESS ? ETHER_ADDRESS.toLowerCase() : address;

const sum = (side: DeepReadonly<BookState['asks']>) =>
  Object.values(side).reduce((total, size) => total + size, 0n);

// Ekubo limit orders https://docs.ekubo.org/
// An onchain order book: makers rest sizes at price levels one basis point
// apart and takers fill them level by level, at the price of each level and
// without a fee.
export class EkuboLimitOrders
  extends SimpleExchange
  implements IDex<EkuboLimitOrdersData>
{
  public static readonly dexKeysWithNetwork: {
    key: string;
    networks: Network[];
  }[] = getDexKeysWithNetwork(EKUBO_LIMIT_ORDERS_CONFIG);

  public readonly hasConstantPriceLargeAmounts = false;
  public readonly needWrapNative = false;
  public readonly isFeeOnTransferSupported = false;

  private readonly logger: Logger;
  private readonly books: EkuboLimitOrdersBooks;

  private pendingState?: {
    blockNumber: number;
    nextBlock: number;
    state: Promise<DeepReadonly<LimitOrdersState>>;
  };

  private decimals: Record<string, number> = {
    [ETHER_ADDRESS.toLowerCase()]: 18,
  };

  public constructor(
    readonly network: Network,
    readonly dexKey: string,
    readonly dexHelper: IDexHelper,
  ) {
    super(dexHelper, dexKey);

    this.logger = dexHelper.getLogger(dexKey);
    this.books = new EkuboLimitOrdersBooks(
      dexKey,
      network,
      dexHelper,
      this.logger,
      EKUBO_LIMIT_ORDERS_CONFIG[dexKey][network],
    );
  }

  public async initializePricing(blockNumber: number) {
    await this.books.initialize(blockNumber);
  }

  private poolIdentifier(token0: string, token1: string): string {
    return `${this.dexKey}_${bookKey(token0, token1)}`.toLowerCase();
  }

  private sortTokens(
    srcToken: Token,
    destToken: Token,
  ): { token0: string; token1: string; srcIsToken1: boolean } | null {
    const src = toEkuboAddress(srcToken.address);
    const dest = toEkuboAddress(destToken.address);
    if (src === dest) return null;

    return BigInt(src) < BigInt(dest)
      ? { token0: src, token1: dest, srcIsToken1: false }
      : { token0: dest, token1: src, srcIsToken1: true };
  }

  // The state the logs keep current, or one read from the chain when the
  // subscription is not available or was invalidated.
  private async getState(
    blockNumber: number,
  ): Promise<DeepReadonly<LimitOrdersState>> {
    const tracked = this.books.getState(blockNumber);
    if (tracked) return tracked;

    // Only one full scan at a time. Requests for newer blocks share one
    // follow-up scan at the highest block requested while the scan ran.
    while (this.pendingState) {
      const pending = this.pendingState;
      if (pending.blockNumber >= blockNumber) return pending.state;
      pending.nextBlock = Math.max(blockNumber, pending.nextBlock);
      await pending.state;
      blockNumber = pending.nextBlock;
    }

    const state = this.books.generateState(blockNumber);
    this.pendingState = { blockNumber, nextBlock: blockNumber, state };
    try {
      const generated = await state;
      this.books.setState(generated, blockNumber);
      return generated;
    } finally {
      this.pendingState = undefined;
    }
  }

  public async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    side: SwapSide,
    blockNumber: number,
  ): Promise<string[]> {
    if (side !== SwapSide.SELL) return [];
    const tokens = this.sortTokens(srcToken, destToken);
    if (!tokens) return [];

    let state: DeepReadonly<LimitOrdersState>;
    try {
      state = await this.getState(blockNumber);
    } catch (e) {
      this.logger.error(`${this.dexKey}: failed to read the books`, e);
      return [];
    }
    const book = state.books[bookKey(tokens.token0, tokens.token1)];
    if (
      !book ||
      !Object.keys(tokens.srcIsToken1 ? book.asks : book.bids).length
    ) {
      return [];
    }

    return [this.poolIdentifier(tokens.token0, tokens.token1)];
  }

  public async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<null | ExchangePrices<EkuboLimitOrdersData>> {
    const tokens = this.sortTokens(srcToken, destToken);
    if (!tokens) return null;
    const { token0, token1, srcIsToken1 } = tokens;

    const poolIdentifier = this.poolIdentifier(token0, token1);
    if (limitPools && !limitPools.includes(poolIdentifier)) return null;

    // Exact output is not offered. Executor03 appends the addresses of both
    // tokens to the calldata of a swap, the marker of a native token included,
    // and the router rejects calldata with bytes after the route.
    if (side !== SwapSide.SELL) return null;

    let state: DeepReadonly<LimitOrdersState>;
    try {
      state = await this.getState(blockNumber);
    } catch (e) {
      this.logger.error(`${this.dexKey}: failed to read the books`, e);
      return null;
    }

    const book = state.books[bookKey(token0, token1)];
    if (!book) return null;

    // the taker receives token0 from asks and token1 from bids
    const takeAsks = srcIsToken1;
    const levels = getQuoteLevels(book, takeAsks);
    if (!levels.length) return null;

    const unitQuote = quoteTake(levels, getBigIntPow(srcToken.decimals));

    const bestLevel = levels[0].level;
    let lastLevel = bestLevel;
    let anyFillable = false;

    const prices: bigint[] = [];
    const gasCost: number[] = [];

    for (const amount of amounts) {
      const quote = quoteTake(levels, amount);

      if (!quote || quote.calculated === 0n) {
        prices.push(0n);
        gasCost.push(0);
        continue;
      }

      anyFillable = true;
      if (
        takeAsks ? quote.lastLevel > lastLevel : quote.lastLevel < lastLevel
      ) {
        lastLevel = quote.lastLevel;
      }

      prices.push(quote.calculated);
      gasCost.push(takeGasCost(quote, bestLevel));
    }

    if (!anyFillable) return null;

    return [
      {
        prices,
        unit: unitQuote?.calculated ?? 0n,
        data: {
          token0,
          token1,
          isToken1: srcIsToken1,
          ...takeWindow(bestLevel, lastLevel, takeAsks),
        },
        poolIdentifiers: [poolIdentifier],
        exchange: this.dexKey,
        gasCost,
        poolAddresses: [LIMIT_ORDERS_ADDRESS],
      },
    ];
  }

  public getDexParam(
    srcToken: Address,
    destToken: Address,
    srcAmount: NumberAsString,
    _destAmount: NumberAsString,
    recipient: Address,
    data: EkuboLimitOrdersData,
    side: SwapSide,
  ): DexExchangeParam {
    if (side !== SwapSide.SELL) {
      throw new Error(`${this.dexKey}: exact output is not supported`);
    }

    const [input, output] = data.isToken1
      ? [data.token1, data.token0]
      : [data.token0, data.token1];
    if (
      typeof data.isToken1 !== 'boolean' ||
      input.toLowerCase() !== toEkuboAddress(srcToken) ||
      output.toLowerCase() !== toEkuboAddress(destToken)
    ) {
      throw new Error(`${this.dexKey}: book tokens do not match the swap`);
    }

    return {
      needWrapNative: this.needWrapNative,
      exchangeData: encodeTakeRoute({
        token0: data.token0,
        token1: data.token1,
        isToken1: data.isToken1,
        amount: BigInt(srcAmount),
        startLevel: data.startLevel,
        limitLevel: data.limitLevel,
        recipient,
      }),
      targetExchange: YUL_ROUTER_ADDRESS,
      dexFuncHasRecipient: true,
      returnAmountPos: undefined,
      sendEthButSupportsInsertFromAmount: true,
      // the int128 amount is the low half of the word the executor writes
      amountsPacked128: true,
      insertFromAmountPos: ROUTE_AMOUNT_OFFSET - 16,
      strictExchangeData: true,
    };
  }

  public getCalldataGasCost(
    _poolPrices: PoolPrices<EkuboLimitOrdersData>,
  ): number | number[] {
    // 163 packed bytes: three flag and count bytes, six addresses, two int128
    // and two int24
    return (
      CALLDATA_GAS_COST.DEX_OVERHEAD +
      3 * CALLDATA_GAS_COST.ZERO_BYTE +
      2 * CALLDATA_GAS_COST.NONZERO_BYTE +
      6 * 20 * CALLDATA_GAS_COST.NONZERO_BYTE +
      16 * CALLDATA_GAS_COST.ZERO_BYTE +
      10 * CALLDATA_GAS_COST.NONZERO_BYTE +
      6 * CALLDATA_GAS_COST.ZERO_BYTE +
      6 * CALLDATA_GAS_COST.NONZERO_BYTE
    );
  }

  public async updatePoolState(): Promise<void> {
    const blockNumber = await this.dexHelper.provider.getBlockNumber();
    const state = await this.books.generateState(blockNumber);
    this.books.setState(state, blockNumber);

    const tokenAddresses = Array.from(
      new Set(
        Object.values(state.books).flatMap(book => [
          toParaSwapAddress(book.token0),
          toParaSwapAddress(book.token1),
        ]),
      ),
    ).filter(address => this.decimals[address] === undefined);

    if (!tokenAddresses.length) return;

    const results = await this.dexHelper.multiWrapper.tryAggregate(
      false,
      tokenAddresses.map(target => ({
        target,
        callData: erc20Iface.encodeFunctionData('decimals'),
        decodeFunction: uint8ToNumber,
      })),
      blockNumber,
    );

    tokenAddresses.forEach((address, i) => {
      if (results[i].success) this.decimals[address] = results[i].returnData;
    });
  }

  public async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    const state = this.books.getStaleState();
    if (!state) return [];

    const token = toEkuboAddress(tokenAddress);

    const books = Object.values(state.books)
      .filter(book => book.token0 === token || book.token1 === token)
      .map(book => {
        const tokenIs0 = book.token0 === token;
        const connector = toParaSwapAddress(
          tokenIs0 ? book.token1 : book.token0,
        );

        return {
          connector,
          connectorDecimals: this.decimals[connector],
          // selling the token fills the makers who sell the connector
          connectorDepth: sum(tokenIs0 ? book.bids : book.asks),
          tokenDepth: sum(tokenIs0 ? book.asks : book.bids),
        };
      })
      .filter(book => book.connectorDecimals !== undefined);

    const usd = await this.dexHelper.getUsdTokenAmounts(
      books.flatMap(book => [
        [book.connector, book.connectorDepth],
        [toParaSwapAddress(token), book.tokenDepth],
      ]),
    );

    return books
      .map((book, i) => ({
        exchange: this.dexKey,
        address: LIMIT_ORDERS_ADDRESS,
        connectorTokens: [
          {
            address: book.connector,
            decimals: book.connectorDecimals,
            liquidityUSD: usd[i * 2 + 1],
          },
        ],
        liquidityUSD: usd[i * 2],
      }))
      .filter(
        pool => pool.liquidityUSD > 0 || pool.connectorTokens[0].liquidityUSD,
      )
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  // Enumerated mode. A book pays out token0 from its asks and token1 from its
  // bids, so each direction has its own capacity.
  public getPoolReserves(): PoolReserves[] {
    const state = this.books.getStaleState();
    if (!state) {
      throw new PoolReservesNotReadyError(this.dexKey, 'no book state');
    }

    return Object.values(state.books).map(book => {
      const token0 = toParaSwapAddress(book.token0);
      const token1 = toParaSwapAddress(book.token1);

      return {
        dex: this.dexKey,
        id: bookKey(book.token0, book.token1),
        address: LIMIT_ORDERS_ADDRESS.toLowerCase(),
        reserves: directionalReserves([
          { src: token1, dest: token0, capacity: sum(book.asks) },
          { src: token0, dest: token1, capacity: sum(book.bids) },
        ]),
      };
    });
  }

  // LEGACY
  public getAdapters(
    _side: SwapSide,
  ): { name: string; index: number }[] | null {
    return null;
  }

  // LEGACY
  public getAdapterParam(
    _srcToken: string,
    _destToken: string,
    _srcAmount: string,
    _destAmount: string,
    _data: EkuboLimitOrdersData,
    _side: SwapSide,
  ): AdapterExchangeParam {
    return {
      targetExchange: this.dexKey,
      payload: '',
      networkFee: '0',
    };
  }
}
