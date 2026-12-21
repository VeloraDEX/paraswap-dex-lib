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
  GAS,
  MAX_LIST_ENTRIES,
  MAX_UNSPENT_BPS,
  OloBookConfig,
} from './config';
import { OloBookEventPool } from './olo-book-pool';
import { AMOUNT_LIMIT, quoteDown, TakeRefusal } from './math';
import { consumedOrders, encodeTakeList, planTake, takeGas } from './take-list';

// The router's take word (limitorder-org/v1-periphery, docs/OLO_ROUTER.md,
// "Interface"): buyBase bit 0 | amount bits 1-112 (0: auto, what is left of
// amountIn) | mode bits 113-120 (QUOTE 0x02). An auto take is input-sized: a
// sell in base mode, a buy in quote mode.
const TAKE_BUY_AUTO = 1n | (0x02n << 113n);
const TAKE_SELL_AUTO = 0n;
// `dest`: the recipient (bits 0-159) | the deadline (bits 160-223).
const NO_DEADLINE = ((1n << 64n) - 1n) << 160n;
// `swap(c, take, amounts, dest, list)`: `amounts` is the third word.
const AMOUNTS_POS = 4 + 2 * 32;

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

  private decimals: Record<string, number> = {};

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
      .filter(({ ver, buy }) => consumedOrders(ver, buy).length > 0)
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
      const orders = consumedOrders(ver, buy).slice(0, MAX_LIST_ENTRIES);
      if (orders.length === 0) continue;

      const quote = (amount: bigint) => {
        if (amount === 0n || amount >= AMOUNT_LIMIT) return undefined;
        let plan;
        try {
          plan = planTake(orders, buy, amount, ver.feePpm, BACKUP_ENTRIES);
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
      };
      const out = (plan: ReturnType<typeof quote>) =>
        plan ? (buy ? plan.outcome.base : plan.outcome.quoteAmount) : 0n;

      const plans = amounts.map(quote);
      const prices = plans.map(out);
      if (prices.every(p => p === 0n)) continue;
      const gasCost = plans.map(p => (p ? takeGas(p, GAS) : 0));
      // the list for the largest amount that fills: it serves every smaller one
      let largest = plans.length - 1;
      while (largest > 0 && !plans[largest]?.outcome.fills.length) largest--;
      const list = encodeTakeList(plans[largest]!.listed);

      result.push({
        prices,
        unit: out(quote(unitAmount)),
        data: {
          marketId: market.marketId,
          version: ver.version,
          c: ver.c,
          buy,
          list,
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
    // swap(c, take, amounts, dest, list): four words and the list's bytes
    const listBytes = (poolPrices.data.list.length - 2) / 2;
    return (
      CALLDATA_GAS_COST.DEX_OVERHEAD +
      CALLDATA_GAS_COST.FULL_WORD * 2 +
      CALLDATA_GAS_COST.AMOUNT +
      CALLDATA_GAS_COST.ADDRESS +
      CALLDATA_GAS_COST.OFFSET_SMALL +
      CALLDATA_GAS_COST.LENGTH_SMALL +
      listBytes * CALLDATA_GAS_COST.NONZERO_BYTE
    );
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
   * One take through OloRouter's `swap`, paid by the router's callback from the
   * executor (which approves the router). The take's amount is the router's
   * auto amount (0: all of amountIn), and amountIn is the low half of the
   * `amounts` word, so the executor's full-word insert of the swap's amount at
   * that word sets amountIn and leaves amountOut 0: the router then needs no
   * other change, and Augustus checks the output.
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
    const list = this.freshList(data, BigInt(srcAmount)) ?? data.list;
    const exchangeData = this.routerIface.encodeFunctionData('swap', [
      data.c,
      data.buy ? TAKE_BUY_AUTO : TAKE_SELL_AUTO,
      BigInt(srcAmount), // amountIn, amountOut 0
      BigInt(recipient) | NO_DEADLINE,
      list,
    ]);
    return {
      needWrapNative: this.needWrapNative,
      dexFuncHasRecipient: true,
      exchangeData,
      targetExchange: this.params.router,
      spender: this.params.router,
      insertFromAmountPos: AMOUNTS_POS,
      returnAmountPos: extractReturnAmountPosition(
        this.routerIface,
        'swap',
        'received',
      ),
    };
  }

  /**
   * The take list rebuilt from the latest state this instance holds, for the
   * amount being sent, or undefined (then the pricing's list is used: it was
   * built for the largest amount priced, and a base-mode take stops reading at
   * its amount).
   */
  private freshList(data: OloBookData, amount: bigint): string | undefined {
    const state = this.eventPool.getStaleState();
    const ver = state?.markets[data.marketId]?.versions[data.version];
    if (!ver || ver.c !== data.c) return undefined;
    const orders = consumedOrders(ver, data.buy).slice(0, MAX_LIST_ENTRIES);
    if (orders.length === 0 || amount === 0n || amount >= AMOUNT_LIMIT)
      return undefined;
    try {
      const plan = planTake(
        orders,
        data.buy,
        amount,
        ver.feePpm,
        BACKUP_ENTRIES,
      );
      return plan.outcome.fills.length
        ? encodeTakeList(plan.listed)
        : undefined;
    } catch (e) {
      if (e instanceof TakeRefusal) return undefined;
      throw e;
    }
  }

  async updatePoolState(): Promise<void> {}

  async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    const state = this.eventPool.getStaleState();
    if (!state) return [];
    const token = tokenAddress.toLowerCase();
    const pools: PoolLiquidity[] = [];
    for (const market of Object.values(state.markets)) {
      if (market.proprietary) continue;
      if (market.base !== token && market.quote !== token) continue;
      let baseHeld = 0n; // the asks' base
      let quoteHeld = 0n; // the bids' quote
      for (const ver of Object.values(market.versions)) {
        for (const o of consumedOrders(ver, true)) {
          baseHeld += o.order.open * 10n ** BigInt(o.order.q);
        }
        for (const o of consumedOrders(ver, false)) {
          quoteHeld += quoteDown(
            o.order.open * 10n ** BigInt(o.order.q),
            o.order.tick,
          );
        }
      }
      if (baseHeld === 0n && quoteHeld === 0n) continue;
      const [baseDec, quoteDec] = await this.getDecimals([
        market.base,
        market.quote,
      ]);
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
        poolIdentifier: this.poolIdentifier(
          market.marketId,
          market.currentVersion,
        ),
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
    return pools
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  private erc20Iface = new Interface([
    'function decimals() view returns (uint8)',
  ]);

  private async getDecimals(tokens: Address[]): Promise<number[]> {
    const missing = tokens.filter(t => this.decimals[t] === undefined);
    if (missing.length) {
      const res = await this.dexHelper.multiWrapper.aggregate<number>(
        missing.map(t => ({
          target: t,
          callData: this.erc20Iface.encodeFunctionData('decimals'),
          decodeFunction: (r: any) =>
            Number(
              this.erc20Iface.decodeFunctionResult(
                'decimals',
                typeof r === 'string' ? r : r.returnData,
              )[0],
            ),
        })),
      );
      missing.forEach((t, i) => (this.decimals[t] = res[i]));
    }
    return tokens.map(t => this.decimals[t]);
  }

  releaseResources(): AsyncOrSync<void> {}
}
