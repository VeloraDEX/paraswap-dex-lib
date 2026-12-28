import { Interface } from '@ethersproject/abi';
import { AsyncOrSync, DeepReadonly } from 'ts-essentials';
import {
  Token,
  Address,
  ExchangePrices,
  PoolPrices,
  AdapterExchangeParam,
  PoolLiquidity,
  Logger,
  DexExchangeParam,
  NumberAsString,
} from '../../types';
import { SwapSide, Network } from '../../constants';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import { getDexKeysWithNetwork } from '../../utils';
import { IDex } from '../../dex/idex';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { SimpleExchange } from '../simple-exchange';
import { extractReturnAmountPosition } from '../../executor/utils';
import OloRouterABI from '../../abi/olo-book/OloRouter.json';
import {
  DexParams,
  Market,
  MarketVersion,
  OloBookData,
  PoolState,
} from './types';
import {
  BACKUP_ENTRIES,
  FLIP_PROBES,
  GAS,
  MAX_FLIPS,
  MAX_LIST_ENTRIES,
  MAX_UNSPENT_BPS,
  OloBookConfig,
  SEAT_EXPIRY_MARGIN_S,
  TOP_POOLS_STATE_TTL_MS,
} from './config';
import { OloBookEventPool } from './olo-book-pool';
import {
  AMOUNT_LIMIT,
  quoteDown,
  simulateTake,
  TakeOutcome,
  TakeRefusal,
} from './math';
import {
  consumedOrders,
  encodeFlipsHop,
  encodeTakeList,
  ListedOrder,
  movedPositions,
  pendingFlipOrders,
  PlannedTake,
  planTake,
  takeGas,
  toEntries,
} from './take-list';

// The router's take word (limitorder-org/v1-periphery, docs/OLO_ROUTER.md,
// "Interface"): buyBase bit 0 | amount bits 1-112 (0: auto, what is left of
// amountIn) | mode bits 113-120 (QUOTE 0x02). An auto take is input-sized: a
// sell in base mode, a buy in quote mode.
const TAKE_BUY_AUTO = 1n | (0x02n << 113n);
const TAKE_SELL_AUTO = 0n;
// `dest`: the recipient (bits 0-159) | the deadline (bits 160-223).
const NO_DEADLINE = ((1n << 64n) - 1n) << 160n;
// `swap(c, take, amounts, dest, list)`: `amounts` is the third word;
// `swapRoute(amounts, dest, hops)`: the first.
const SWAP_AMOUNTS_POS = 4 + 2 * 32;
const ROUTE_AMOUNTS_POS = 4;
// A route hop's take bits (OLO_ROUTER.md, Interface): its input from the payer,
// its output to the recipient, and flips run before its take.
const FROM_PAYER = 1n << 198n;
const TO_RECIPIENT = 1n << 199n;
const FLIPS = 1n << 200n;

export class OloBook extends SimpleExchange implements IDex<OloBookData> {
  readonly eventPool: OloBookEventPool;

  readonly hasConstantPriceLargeAmounts = false;
  // The book takes WETH, not ETH.
  readonly needWrapNative = true;
  // The book refuses a token whose transfer charges a fee (FeeOnTransfer).
  readonly isFeeOnTransferSupported = false;

  public static dexKeysWithNetwork: { key: string; networks: Network[] }[] =
    getDexKeysWithNetwork(OloBookConfig);

  readonly routerIface = new Interface(OloRouterABI);
  readonly params: DexParams;
  logger: Logger;

  /** token -> its decimals, null for a token whose `decimals()` cannot be read. */
  private decimals: Record<string, number | null> = {};

  constructor(
    readonly network: Network,
    readonly dexKey: string,
    readonly dexHelper: IDexHelper,
  ) {
    super(dexHelper, dexKey);
    this.logger = dexHelper.getLogger(dexKey);
    this.params = OloBookConfig[dexKey][network];
    this.eventPool = new OloBookEventPool(
      dexKey,
      network,
      dexHelper,
      this.logger,
      this.params,
    );
  }

  async initializePricing(blockNumber: number) {
    await this.eventPool.initialize(blockNumber);
  }

  getAdapters(_side: SwapSide): { name: string; index: number }[] | null {
    return null;
  }

  // One pool per market version: a take fills one version, at its fee
  // (docs/OLO_INDEXING.md, section 6, "Versions").
  private poolIdentifier(marketId: number, version: number) {
    return `${this.dexKey}_${marketId}_${version}`.toLowerCase();
  }

  /** The versions of every market of the pair that hold orders the swap would take. */
  private versionsFor(
    state: DeepReadonly<PoolState>,
    srcToken: Token,
    destToken: Token,
  ): {
    market: DeepReadonly<Market>;
    ver: DeepReadonly<MarketVersion>;
    buy: boolean;
  }[] {
    const src = this.dexHelper.config.wrapETH(srcToken).address.toLowerCase();
    const dest = this.dexHelper.config.wrapETH(destToken).address.toLowerCase();
    const out = [];
    for (const market of Object.values(state.markets)) {
      // a proprietary market's policy may refuse the router: left out
      if (market.proprietary) continue;
      let buy: boolean;
      if (market.base === src && market.quote === dest) buy = false;
      else if (market.quote === src && market.base === dest) buy = true;
      else continue;
      for (const ver of Object.values(market.versions)) {
        out.push({ market, ver, buy });
      }
    }
    return out;
  }

  /** The unix time a flip is priced for: a seat expiring before the transaction lands does not count. */
  now = () => Math.floor(Date.now() / 1000) + SEAT_EXPIRY_MARGIN_S;

  /**
   * The orders a take of the version consumes, best first: its resting orders
   * and, in the market's current version, the legs pending flips would grow
   * (a router FLIPS hop runs them just before the take). A pending flip of a
   * pair still in an older version moves the pair's legs to the current one,
   * where they are priced: the older version leaves those orders out.
   */
  private ordersFor(
    state: DeepReadonly<PoolState>,
    market: DeepReadonly<Market>,
    ver: DeepReadonly<MarketVersion>,
    buy: boolean,
  ): ListedOrder[] {
    const flips = pendingFlipOrders(
      state,
      market.marketId,
      buy,
      this.now(),
      FLIP_PROBES,
    );
    if (ver.version === market.currentVersion)
      return consumedOrders(ver, buy, flips);
    const moved = movedPositions(flips, ver.version);
    return consumedOrders(ver, buy).filter(
      o => o.kind !== 'pool' || !moved.has(o.pos),
    );
  }

  /**
   * The take of `amount`, or undefined when the book refuses it or is too thin
   * for it. A list names at most MAX_LIST_ENTRIES orders. When the walk of the
   * whole side would name more, the backups are cut first; and when the orders
   * that fill are themselves too many, those too small to matter for the
   * amount are left out (a list need not name every order), from 1/256 of the
   * amount and doubling until the list fits. So many small orders at the best prices
   * do not hide the depth behind them.
   */
  private plan(
    orders: ListedOrder[],
    buy: boolean,
    amount: bigint,
    feePpm: number,
  ): PlannedTake | undefined {
    if (amount === 0n || amount >= AMOUNT_LIMIT) return undefined;
    // what an order takes of the input: base for a sell, quote for a buy
    const takes = (o: ListedOrder) => {
      const base = o.order.open * 10n ** BigInt(o.order.q);
      return buy ? quoteDown(base, o.order.tick) : base;
    };
    const planWith = (candidates: ListedOrder[], backups: number) =>
      planTake(candidates, buy, amount, feePpm, backups, MAX_FLIPS);
    let plan: PlannedTake;
    try {
      let candidates = orders;
      for (let floor = 0n; ; ) {
        plan = planWith(candidates, BACKUP_ENTRIES);
        if (plan.listed.length <= MAX_LIST_ENTRIES) break;
        // the backups go first: an order that fills is not left out for them
        const bare = planWith(candidates, 0);
        if (bare.listed.length <= MAX_LIST_ENTRIES) {
          const room = MAX_LIST_ENTRIES - bare.listed.length;
          plan = room ? planWith(candidates, room) : bare;
          break;
        }
        floor = floor === 0n ? amount / 256n || 1n : floor * 2n;
        if (floor > amount) return undefined;
        candidates = orders.filter(o => takes(o) >= floor);
      }
    } catch (e) {
      if (e instanceof TakeRefusal) return undefined;
      throw e;
    }
    // what the input pays: quote with the fee for a buy, base for a sell
    const spent = buy ? plan.outcome.quoteAmount : plan.outcome.base;
    if ((amount - spent) * 10_000n > amount * MAX_UNSPENT_BPS) {
      return undefined; // the book is too thin for this amount
    }
    return plan;
  }

  /** The output of `amount` walked over a list as it stands, 0 when the walk refuses it or leaves too much unspent. */
  private walkList(
    listed: ListedOrder[],
    buy: boolean,
    amount: bigint,
    feePpm: number,
  ): bigint {
    let outcome: TakeOutcome;
    try {
      outcome = simulateTake(
        { buy, amount, quoteMode: buy, feePpm },
        toEntries(listed),
      );
    } catch (e) {
      if (e instanceof TakeRefusal) return 0n;
      throw e;
    }
    const spent = buy ? outcome.quoteAmount : outcome.base;
    if ((amount - spent) * 10_000n > amount * MAX_UNSPENT_BPS) return 0n;
    return buy ? outcome.base : outcome.quoteAmount;
  }

  /** A plan's list and flips as the transaction builder reads them back. */
  private takeData(plan: PlannedTake): Pick<OloBookData, 'list' | 'flips'> {
    const { list, offsets } = encodeTakeList(plan.listed);
    if (!plan.flips.length) return { list };
    return {
      list,
      flips: plan.flips.map(({ flip, index }) => ({
        strategy: flip.strategy,
        pairId: flip.pairId,
        tag: '0x' + flip.tag.toString(16),
        probes: flip.probes,
        entry: offsets[index],
      })),
    };
  }

  async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    side: SwapSide,
    _blockNumber: number,
  ): Promise<string[]> {
    if (side === SwapSide.BUY) return [];
    const state = this.eventPool.getStaleState();
    if (!state) return [];
    return this.versionsFor(state, srcToken, destToken)
      .filter(
        ({ market, ver, buy }) =>
          this.ordersFor(state, market, ver, buy).length > 0,
      )
      .map(({ market, ver }) =>
        this.poolIdentifier(market.marketId, ver.version),
      );
  }

  async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<null | ExchangePrices<OloBookData>> {
    // v1 prices exact-in swaps only
    if (side === SwapSide.BUY) return null;
    const state = this.eventPool.getState(blockNumber);
    if (!state) return null;

    const unitAmount = 10n ** BigInt(srcToken.decimals);
    const result: ExchangePrices<OloBookData> = [];
    for (const { market, ver, buy } of this.versionsFor(
      state,
      srcToken,
      destToken,
    )) {
      const id = this.poolIdentifier(market.marketId, ver.version);
      if (limitPools && !limitPools.includes(id)) continue;
      const orders = this.ordersFor(state, market, ver, buy);
      if (orders.length === 0) continue;

      const quote = (amount: bigint) =>
        this.plan(orders, buy, amount, ver.feePpm);
      const out = (plan: PlannedTake | undefined) =>
        plan ? (buy ? plan.outcome.base : plan.outcome.quoteAmount) : 0n;

      const plans = amounts.map(quote);
      const gasCost = plans.map(p => (p ? takeGas(p, GAS) : 0));
      // the list kept in `data`: the largest amount's that fills
      let largest = plans.length - 1;
      while (largest > 0 && !plans[largest]?.outcome.fills.length) largest--;
      const kept = plans[largest];
      if (!kept?.outcome.fills.length) continue;
      // An amount (the unit amount too) prices at the lower of its own plan
      // and the walk of the kept list: a transaction builder without live state sends that list, and one
      // with it plans the amount again, so the price holds either way.
      const served = (amount: bigint, own: bigint) => {
        if (own === 0n) return own;
        const viaKept = this.walkList(kept.listed, buy, amount, ver.feePpm);
        return viaKept < own ? viaKept : own;
      };
      const prices = plans.map((p, i) =>
        i === largest ? out(p) : served(amounts[i], out(p)),
      );
      if (prices.every(p => p === 0n)) continue;

      result.push({
        prices,
        unit: served(unitAmount, out(quote(unitAmount))),
        data: {
          marketId: market.marketId,
          version: ver.version,
          c: ver.c,
          buy,
          ...this.takeData(plans[largest]!),
        },
        exchange: this.dexKey,
        poolIdentifiers: [id],
        poolAddresses: [this.params.router],
        gasCost,
      });
    }
    return result.length ? result : null;
  }

  getCalldataGasCost(poolPrices: PoolPrices<OloBookData>): number | number[] {
    // swap(c, take, amounts, dest, list): four words and the list's bytes; a
    // FLIPS hop adds its 80-byte head and 38 bytes a flip
    const { list, flips } = poolPrices.data;
    const listBytes = (list.length - 2) / 2;
    const flipBytes = flips?.length ? 1 + 80 + 38 * flips.length : 0;
    const cost =
      CALLDATA_GAS_COST.DEX_OVERHEAD +
      CALLDATA_GAS_COST.FULL_WORD * 2 +
      CALLDATA_GAS_COST.AMOUNT +
      CALLDATA_GAS_COST.ADDRESS +
      CALLDATA_GAS_COST.OFFSET_SMALL +
      CALLDATA_GAS_COST.LENGTH_SMALL +
      (listBytes + flipBytes) * CALLDATA_GAS_COST.NONZERO_BYTE;
    // one cost per amount, as `gasCost` is (the pricing helper adds them by
    // index on rollups): the kept list's, and none where the amount has no price
    return poolPrices.prices.map(p => (p === 0n ? 0 : cost));
  }

  // V5 only; this integration is V6 (getDexParam).
  getAdapterParam(
    _srcToken: string,
    _destToken: string,
    _srcAmount: string,
    _destAmount: string,
    _data: OloBookData,
    _side: SwapSide,
  ): AdapterExchangeParam {
    return {
      targetExchange: this.params.router,
      payload: '0x',
      networkFee: '0',
    };
  }

  /**
   * One take through OloRouter, paid by the router's callback from the executor
   * (which approves the router). The take's amount is the router's auto amount
   * (0: all of amountIn), and amountIn is the low half of the `amounts` word,
   * so the executor's full-word insert of the swap's amount at that word sets
   * amountIn and leaves amountOut 0: the router then needs no other change, and
   * Augustus checks the output.
   *
   * A take without pending flips is `swap(c, take, amounts, dest, list)`. One
   * with flips is `swapRoute(amounts, dest, hops)` with a single FLIPS hop
   * (from the payer, to the recipient): the router runs each flip, writes the
   * position of the leg it grew into that leg's entry, then takes.
   */
  getDexParam(
    _srcToken: Address,
    _destToken: Address,
    srcAmount: NumberAsString,
    _destAmount: NumberAsString,
    recipient: Address,
    data: OloBookData,
    side: SwapSide,
  ): DexExchangeParam {
    if (side === SwapSide.BUY)
      throw new Error(`${this.dexKey}: BUY not supported`);
    const { list, flips } = this.freshTake(data, BigInt(srcAmount)) ?? data;
    const take = data.buy ? TAKE_BUY_AUTO : TAKE_SELL_AUTO;
    const amounts = BigInt(srcAmount); // amountIn, amountOut 0
    const dest = BigInt(recipient) | NO_DEADLINE;
    const route = !!flips?.length;
    const exchangeData = route
      ? this.routerIface.encodeFunctionData('swapRoute', [
          amounts,
          dest,
          encodeFlipsHop(
            data.c,
            take | FROM_PAYER | TO_RECIPIENT | FLIPS,
            list,
            flips!.map(f => ({ ...f, tag: BigInt(f.tag) })),
          ),
        ])
      : this.routerIface.encodeFunctionData('swap', [
          data.c,
          take,
          amounts,
          dest,
          list,
        ]);
    return {
      needWrapNative: this.needWrapNative,
      dexFuncHasRecipient: true,
      exchangeData,
      targetExchange: this.params.router,
      spender: this.params.router,
      insertFromAmountPos: route ? ROUTE_AMOUNTS_POS : SWAP_AMOUNTS_POS,
      returnAmountPos: extractReturnAmountPosition(
        this.routerIface,
        route ? 'swapRoute' : 'swap',
        'received',
      ),
    };
  }

  /**
   * The take rebuilt for the amount being sent from the state this instance
   * holds, when that state is valid and following the chain; else undefined
   * (then the pricing's take is used: it was built for the largest amount
   * priced, and a base-mode take stops reading at its amount). A state that is
   * invalid or lagging is not used: it would replace a list priced on the book
   * with one from an older book.
   */
  private freshTake(
    data: OloBookData,
    amount: bigint,
  ): Pick<OloBookData, 'list' | 'flips'> | undefined {
    const state = this.eventPool.getLiveState();
    const market = state?.markets[data.marketId];
    const ver = market?.versions[data.version];
    if (!state || !market || !ver || ver.c !== data.c) return undefined;
    const orders = this.ordersFor(state, market, ver, data.buy);
    if (orders.length === 0) return undefined;
    const plan = this.plan(orders, data.buy, amount, ver.feePpm);
    return plan?.outcome.fills.length ? this.takeData(plan) : undefined;
  }

  // The pool tracker calls updatePoolState and getTopPoolsForToken on a
  // service without a block manager, where the event subscriber is never
  // initialized and holds no state. There the state is built straight from
  // the chain, as a cold start builds it (the cold-start package, else the
  // replay; then the chain check), and kept for TOP_POOLS_STATE_TTL_MS.
  private topPoolsState?: { state: DeepReadonly<PoolState>; at: number };
  private topPoolsBuild?: Promise<DeepReadonly<PoolState>>;

  private async poolsState(): Promise<DeepReadonly<PoolState> | null> {
    const live = this.eventPool.getStaleState();
    if (live) return live;
    const kept = this.topPoolsState;
    if (kept && Date.now() - kept.at < TOP_POOLS_STATE_TTL_MS)
      return kept.state;
    try {
      this.topPoolsBuild ??= this.eventPool.generateState('latest');
      const state = await this.topPoolsBuild;
      this.topPoolsState = { state, at: Date.now() };
      return state;
    } catch (e) {
      this.logger.error(
        `${this.dexKey}: building the state for top pools failed`,
        e,
      );
      return kept?.state ?? null;
    } finally {
      this.topPoolsBuild = undefined;
    }
  }

  async updatePoolState(): Promise<void> {
    await this.poolsState();
  }

  async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    const state = await this.poolsState();
    if (!state) return [];
    const token = tokenAddress.toLowerCase();
    const pools: PoolLiquidity[] = [];
    // one pool per version, as pricing identifies them
    for (const market of Object.values(state.markets)) {
      if (market.proprietary) continue;
      if (market.base !== token && market.quote !== token) continue;
      for (const ver of Object.values(market.versions)) {
        let baseHeld = 0n; // the asks' base
        let quoteHeld = 0n; // the bids' quote
        for (const o of this.ordersFor(state, market, ver, true)) {
          baseHeld += o.order.open * 10n ** BigInt(o.order.q);
        }
        for (const o of this.ordersFor(state, market, ver, false)) {
          quoteHeld += quoteDown(
            o.order.open * 10n ** BigInt(o.order.q),
            o.order.tick,
          );
        }
        if (baseHeld === 0n && quoteHeld === 0n) continue;
        const [baseDec, quoteDec] = await this.getDecimals([
          market.base,
          market.quote,
        ]);
        // anyone lists a market: one whose token has no readable decimals is left out
        if (baseDec === null || quoteDec === null) continue;
        const [baseUSD, quoteUSD] = await Promise.all([
          this.dexHelper.getTokenUSDPrice(
            { address: market.base, decimals: baseDec },
            baseHeld,
          ),
          this.dexHelper.getTokenUSDPrice(
            { address: market.quote, decimals: quoteDec },
            quoteHeld,
          ),
        ]);
        const isBase = market.base === token;
        pools.push({
          exchange: this.dexKey,
          address: this.params.router,
          poolIdentifier: this.poolIdentifier(market.marketId, ver.version),
          connectorTokens: [
            isBase
              ? {
                  address: market.quote,
                  decimals: quoteDec,
                  liquidityUSD: baseUSD,
                }
              : {
                  address: market.base,
                  decimals: baseDec,
                  liquidityUSD: quoteUSD,
                },
          ],
          // token -> connector consumes the other side's orders
          liquidityUSD: isBase ? quoteUSD : baseUSD,
        });
      }
    }
    return pools
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  private erc20Iface = new Interface([
    'function decimals() view returns (uint8)',
  ]);

  /**
   * Each token's decimals, null where `decimals()` reverts or returns no
   * uint8 (remembered: such a token is not asked again). One token's failure
   * does not fail the others' read.
   */
  private async getDecimals(tokens: Address[]): Promise<(number | null)[]> {
    const missing = [
      ...new Set(tokens.filter(t => this.decimals[t] === undefined)),
    ];
    if (missing.length) {
      const res = await this.dexHelper.multiWrapper.tryAggregate<number | null>(
        false,
        missing.map(t => ({
          target: t,
          callData: this.erc20Iface.encodeFunctionData('decimals'),
          decodeFunction: (r: any) => {
            try {
              const n = Number(
                this.erc20Iface.decodeFunctionResult(
                  'decimals',
                  typeof r === 'string' ? r : r.returnData,
                )[0],
              );
              return Number.isInteger(n) && n >= 0 && n <= 77 ? n : null;
            } catch {
              return null;
            }
          },
        })),
        undefined,
        this.dexHelper.multiWrapper.defaultBatchSize,
        false,
      );
      missing.forEach(
        (t, i) =>
          (this.decimals[t] = res[i].success ? res[i].returnData : null),
      );
    }
    return tokens.map(t => this.decimals[t]);
  }

  releaseResources(): AsyncOrSync<void> {}
}
