import { AsyncOrSync } from 'ts-essentials';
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
import {
  SwapSide,
  Network,
  ETHER_ADDRESS,
  NULL_ADDRESS,
} from '../../constants';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import { getBigIntPow, getDexKeysWithNetwork, isETHAddress } from '../../utils';
import { IDex } from '../../dex/idex';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { MultiCallParams } from '../../lib/multi-wrapper';
import {
  addressDecode,
  booleanDecode,
  uint256ToBigInt,
  uint8ToNumber,
} from '../../lib/decoders';
import { extractReturnAmountPosition } from '../../executor/utils';
import { SimpleExchange } from '../simple-exchange';
import { Interface } from '@ethersproject/abi';
import {
  CurveInfo,
  DexParams,
  LiquistateData,
  PoolState,
  QuoteType,
} from './types';
import {
  LiquistateConfig,
  LIQUISTATE_GAS_COST_BUY,
  LIQUISTATE_GAS_COST_BUY_GRADUATING,
  LIQUISTATE_GAS_COST_SELL,
  LIQUISTATE_ORACLE_MARGIN_BPS,
  LIQUISTATE_ORACLE_MAX_AGE_MS,
  LIQUISTATE_ORACLE_REFRESH_MS,
} from './config';
import { LiquistateEventPool, curveIface } from './liquistate-pool';
import { LiquistateFactory, factoryIface } from './liquistate-factory';
import { buyGraduates, getBuyOutput, getSellOutput } from './liquistate-math';

const graduationIface = new Interface([
  'function oracle() view returns (address)',
  'function priceUsd(address) view returns (uint256)',
  'function gradMcapUsd() view returns (uint256)',
  'function launchSupply() view returns (uint256)',
]);

const USDC_MAINNET = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';

type QuoteUsdPrice = { price: bigint; at: number };

type CurveStatic = CurveInfo & { graduated: boolean };

export class Liquistate extends SimpleExchange implements IDex<LiquistateData> {
  readonly hasConstantPriceLargeAmounts = false;
  // Curves are quoted in native ETH; WETH is (un)wrapped by the executor.
  readonly needWrapNative = false;

  readonly isFeeOnTransferSupported = false;

  public static dexKeysWithNetwork: { key: string; networks: Network[] }[] =
    getDexKeysWithNetwork(LiquistateConfig);

  logger: Logger;

  protected factory: LiquistateFactory;
  // curve address -> event pool
  protected pools: Record<Address, LiquistateEventPool> = {};
  // coin address -> curve address
  protected curveOfCoin: Record<Address, Address> = {};

  constructor(
    readonly network: Network,
    readonly dexKey: string,
    readonly dexHelper: IDexHelper,
    protected config: DexParams = LiquistateConfig[dexKey][network],
  ) {
    super(dexHelper, dexKey);
    this.logger = dexHelper.getLogger(dexKey);
    this.factory = new LiquistateFactory(
      dexKey,
      network,
      dexHelper,
      this.logger,
      this.config.factory.toLowerCase(),
      (curve, blockNumber) => this.addCurves([curve], blockNumber),
    );
  }

  async initializePricing(blockNumber: number) {
    await this.factory.initialize(blockNumber);
    const curves = await this.fetchAllCurves(blockNumber);
    await Promise.all([
      this.addCurves(curves, blockNumber),
      this.refreshQuoteUsdPrices(),
    ]);
    this.startOracleRefresh();
  }

  protected async fetchAllCurves(blockNumber: number): Promise<Address[]> {
    const factory = this.config.factory;
    const [count] = await this.dexHelper.multiWrapper.aggregate<bigint>(
      [
        {
          target: factory,
          callData: factoryIface.encodeFunctionData('allCoinsLength'),
          decodeFunction: uint256ToBigInt,
        },
      ],
      blockNumber,
    );
    if (count === 0n) return [];

    const coins = await this.dexHelper.multiWrapper.aggregate<string>(
      Array.from({ length: Number(count) }, (_, i) => ({
        target: factory,
        callData: factoryIface.encodeFunctionData('allCoins', [i]),
        decodeFunction: addressDecode,
      })),
      blockNumber,
    );
    const curves = await this.dexHelper.multiWrapper.aggregate<string>(
      coins.map(coin => ({
        target: factory,
        callData: factoryIface.encodeFunctionData('curveOf', [coin]),
        decodeFunction: addressDecode,
      })),
      blockNumber,
    );
    return curves.map(c => c.toLowerCase());
  }

  protected async fetchCurveStatics(
    curves: Address[],
    blockNumber: number | 'latest',
  ): Promise<CurveStatic[]> {
    const fields: [string, MultiCallParams<any>['decodeFunction']][] = [
      ['coin', addressDecode],
      ['quoteType', uint8ToNumber],
      ['quoteToken', addressDecode],
      ['virtualQuote', uint256ToBigInt],
      ['launchedAt', uint256ToBigInt],
      ['graduated', booleanDecode],
    ];
    const calls: MultiCallParams<any>[] = curves.flatMap(curve =>
      fields.map(([name, decodeFunction]) => ({
        target: curve,
        callData: curveIface.encodeFunctionData(name),
        decodeFunction,
      })),
    );
    const results = await this.dexHelper.multiWrapper.aggregate<any>(
      calls,
      blockNumber,
    );
    return curves.map((curve, i) => {
      const r = results.slice(i * fields.length, (i + 1) * fields.length);
      const quoteType = Number(r[1]) as QuoteType;
      return {
        curve,
        coin: (r[0] as string).toLowerCase(),
        quoteType,
        quoteToken:
          quoteType === QuoteType.ETH
            ? ETHER_ADDRESS
            : (r[2] as string).toLowerCase(),
        virtualQuote: r[3] as bigint,
        launchedAt: Number(r[4] as bigint),
        graduated: r[5] as boolean,
      };
    });
  }

  protected async addCurves(curves: Address[], blockNumber: number) {
    const fresh = curves.filter(c => !this.pools[c]);
    if (fresh.length === 0) return;
    const [statics, gradParams] = await Promise.all([
      this.fetchCurveStatics(fresh, blockNumber),
      this.fetchGraduationParams(fresh, blockNumber),
    ]);
    await Promise.all(
      statics
        .filter(s => !s.graduated && s.quoteType !== QuoteType.STOCK)
        .map(async ({ graduated: _graduated, ...base }) => {
          const info = { ...base, ...(gradParams[base.curve] ?? {}) };
          const pool = new LiquistateEventPool(
            this.dexKey,
            this.network,
            this.dexHelper,
            this.logger,
            info,
          );
          try {
            await pool.initialize(blockNumber);
          } catch (e) {
            // Leave the curve unregistered so later discovery retries it.
            this.logger.error(
              `${this.dexKey}: failed to initialize curve ${info.curve}`,
              e,
            );
            return;
          }
          this.pools[info.curve] = pool;
          this.curveOfCoin[info.coin] = info.curve;
        }),
    );
  }

  getAdapters(_side: SwapSide): { name: string; index: number }[] | null {
    return null;
  }

  protected isQuoteOf(info: CurveInfo, token: Address): boolean {
    const t = token.toLowerCase();
    if (info.quoteType === QuoteType.ETH) {
      return isETHAddress(t) || this.dexHelper.config.isWETH(t);
    }
    return info.quoteToken === t;
  }

  // Returns the curve for a (quote, coin) pair in either direction.
  protected findPool(
    srcToken: Address,
    destToken: Address,
  ): { pool: LiquistateEventPool; isBuy: boolean } | null {
    const src = srcToken.toLowerCase();
    const dest = destToken.toLowerCase();
    const buyCurve = this.curveOfCoin[dest];
    if (buyCurve) {
      const pool = this.pools[buyCurve];
      if (pool && this.isQuoteOf(pool.info, src)) return { pool, isBuy: true };
    }
    const sellCurve = this.curveOfCoin[src];
    if (sellCurve) {
      const pool = this.pools[sellCurve];
      if (pool && this.isQuoteOf(pool.info, dest))
        return { pool, isBuy: false };
    }
    return null;
  }

  protected poolIdentifier(curve: Address): string {
    return `${this.dexKey}_${curve}`.toLowerCase();
  }

  async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    side: SwapSide,
    _blockNumber: number,
  ): Promise<string[]> {
    // The curve only supports exact-in trades.
    if (side === SwapSide.BUY) return [];
    const found = this.findPool(srcToken.address, destToken.address);
    return found ? [this.poolIdentifier(found.pool.info.curve)] : [];
  }

  async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<null | ExchangePrices<LiquistateData>> {
    if (side === SwapSide.BUY) return null;
    const found = this.findPool(srcToken.address, destToken.address);
    if (!found) return null;
    const { pool, isBuy } = found;
    const { info } = pool;
    const identifier = this.poolIdentifier(info.curve);
    if (limitPools && !limitPools.includes(identifier)) return null;

    // Skip curves still in (or right after) the opening-fee window.
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec - info.launchedAt < this.config.minCurveAgeSec) return null;

    const state = pool.getState(blockNumber);
    if (!state || state.graduated) return null;

    const calc = isBuy ? getBuyOutput : getSellOutput;
    const unitIn = getBigIntPow(srcToken.decimals);
    const prices = amounts.map(a => calc(info, state, a));
    if (prices.every(p => p === 0n)) return null;

    let gasCost: number | number[] = isBuy
      ? LIQUISTATE_GAS_COST_BUY_GRADUATING
      : LIQUISTATE_GAS_COST_SELL;
    if (isBuy) {
      const perAmount = this.buyGasCosts(info, state, amounts);
      // Keep the scalar when every amount needs the graduating-buy gas.
      if (perAmount.some(g => g === LIQUISTATE_GAS_COST_BUY))
        gasCost = perAmount;
    }

    return [
      {
        prices,
        unit: calc(info, state, unitIn),
        data: { exchange: info.curve },
        poolIdentifiers: [identifier],
        exchange: this.dexKey,
        gasCost,
        poolAddresses: [info.curve],
      },
    ];
  }

  // Gas per buy amount: plain buys at LIQUISTATE_GAS_COST_BUY, buys that can
  // reach the graduation market cap at LIQUISTATE_GAS_COST_BUY_GRADUATING.
  // Zero amounts get 0, as the pricing helper requires.
  protected buyGasCosts(
    info: CurveInfo,
    state: PoolState,
    amounts: bigint[],
  ): number[] {
    const cached = this.quoteUsdPrices[info.quoteType];
    const fresh =
      cached && Date.now() - cached.at <= LIQUISTATE_ORACLE_MAX_AGE_MS
        ? cached.price
        : undefined;
    const quoteDecimals = info.quoteType === QuoteType.ETH ? 18 : 6;
    return amounts.map(a => {
      if (a === 0n) return 0;
      return buyGraduates(
        info,
        state,
        a,
        fresh,
        quoteDecimals,
        LIQUISTATE_ORACLE_MARGIN_BPS,
      )
        ? LIQUISTATE_GAS_COST_BUY_GRADUATING
        : LIQUISTATE_GAS_COST_BUY;
    });
  }

  // Reads gradMcapUsd and launchSupply for curves that expose them.
  protected async fetchGraduationParams(
    curves: Address[],
    blockNumber: number | 'latest',
  ): Promise<Record<Address, { gradMcapUsd: bigint; launchSupply: bigint }>> {
    const out: Record<Address, { gradMcapUsd: bigint; launchSupply: bigint }> =
      {};
    if (curves.length === 0) return out;
    try {
      const res = await this.dexHelper.multiWrapper.aggregate<bigint>(
        curves.flatMap(curve =>
          ['gradMcapUsd', 'launchSupply'].map(name => ({
            target: curve,
            callData: graduationIface.encodeFunctionData(name),
            decodeFunction: uint256ToBigInt,
          })),
        ),
        blockNumber,
      );
      curves.forEach((curve, i) => {
        out[curve] = { gradMcapUsd: res[2 * i], launchSupply: res[2 * i + 1] };
      });
    } catch (e) {
      this.logger.error(`${this.dexKey}: failed to read graduation params`, e);
    }
    return out;
  }

  // Refreshes the oracle USD price of ETH and USDC. Failures keep the last
  // good value, which expires after LIQUISTATE_ORACLE_MAX_AGE_MS.
  protected async refreshQuoteUsdPrices(): Promise<void> {
    try {
      if (!this.oracleAddress) {
        const [oracle] = await this.dexHelper.multiWrapper.aggregate<string>([
          {
            target: this.config.factory,
            callData: graduationIface.encodeFunctionData('oracle'),
            decodeFunction: addressDecode,
          },
        ]);
        this.oracleAddress = oracle.toLowerCase();
      }
      const quotes: [QuoteType, Address][] = [
        [QuoteType.ETH, NULL_ADDRESS],
        [QuoteType.USDC, USDC_MAINNET],
      ];
      const prices = await this.dexHelper.multiWrapper.aggregate<bigint>(
        quotes.map(([, token]) => ({
          target: this.oracleAddress!,
          callData: graduationIface.encodeFunctionData('priceUsd', [token]),
          decodeFunction: uint256ToBigInt,
        })),
      );
      const at = Date.now();
      quotes.forEach(([qt], i) => {
        if (prices[i] > 0n) this.quoteUsdPrices[qt] = { price: prices[i], at };
      });
    } catch (e) {
      this.logger.error(`${this.dexKey}: failed to refresh oracle prices`, e);
    }
  }

  protected startOracleRefresh() {
    if (this.oracleTimer) return;
    this.oracleTimer = setInterval(() => {
      this.refreshQuoteUsdPrices().catch(() => undefined);
    }, LIQUISTATE_ORACLE_REFRESH_MS);
    this.oracleTimer.unref?.();
  }

  getCalldataGasCost(
    _poolPrices: PoolPrices<LiquistateData>,
  ): number | number[] {
    return CALLDATA_GAS_COST.DEX_OVERHEAD + CALLDATA_GAS_COST.ADDRESS;
  }

  // V5 only; not used for Augustus V6.
  getAdapterParam(
    _srcToken: string,
    _destToken: string,
    _srcAmount: string,
    _destAmount: string,
    data: LiquistateData,
    _side: SwapSide,
  ): AdapterExchangeParam {
    return {
      targetExchange: data.exchange,
      payload: '0x',
      networkFee: '0',
    };
  }

  // buy(recipient) is payable and spends all of msg.value; it has no minOut.
  // Slippage is enforced by Augustus, which checks the received amount
  // against the user's minimum at the end of the route.
  async getDexParam(
    srcToken: Address,
    destToken: Address,
    srcAmount: NumberAsString,
    _destAmount: NumberAsString,
    recipient: Address,
    data: LiquistateData,
    side: SwapSide,
    executorAddress: Address,
  ): Promise<DexExchangeParam> {
    if (side === SwapSide.BUY)
      throw new Error(`${this.dexKey}: BUY not supported`);
    const curve = data.exchange.toLowerCase();
    const info = await this.resolveCurve(curve);
    const src = srcToken.toLowerCase();
    const dest = destToken.toLowerCase();

    let isBuy: boolean;
    if (dest === info.coin && this.isQuoteOf(info, src)) isBuy = true;
    else if (src === info.coin && this.isQuoteOf(info, dest)) isBuy = false;
    else
      throw new Error(
        `${this.dexKey}: ${src} -> ${dest} does not match curve ${curve}`,
      );
    const ethQuote = info.quoteType === QuoteType.ETH;
    // Native ETH paid out by sell() must land on the executor when it has
    // to be wrapped into WETH afterwards.
    const wrapAfter = !isBuy && this.dexHelper.config.isWETH(destToken);
    const to = wrapAfter ? executorAddress : recipient;

    let fn: 'buy' | 'buyWithToken' | 'sell';
    let exchangeData: string;
    if (isBuy && ethQuote) {
      fn = 'buy';
      exchangeData = curveIface.encodeFunctionData(fn, [to]);
    } else if (isBuy) {
      fn = 'buyWithToken';
      exchangeData = curveIface.encodeFunctionData(fn, [srcAmount, to]);
    } else {
      fn = 'sell';
      exchangeData = curveIface.encodeFunctionData(fn, [srcAmount, to]);
    }

    return {
      needWrapNative: this.needWrapNative,
      needUnwrapNative: ethQuote,
      dexFuncHasRecipient: !wrapAfter,
      exchangeData,
      targetExchange: curve,
      returnAmountPos: extractReturnAmountPosition(
        curveIface,
        fn,
        fn === 'sell' ? 'quoteOut' : 'tokenOut',
      ),
    };
  }

  // Curve metadata is immutable. Use the pricing state when loaded; a
  // builder instance without pricing state reads it from the curve. Throws
  // if it cannot be resolved, so a swap is never encoded for the wrong quote.
  protected curveInfoCache: Record<Address, CurveInfo> = {};
  // USD price (18 decimals) of each quote type, from the factory's oracle.
  protected quoteUsdPrices: Partial<Record<QuoteType, QuoteUsdPrice>> = {};
  protected oracleAddress?: Address;
  protected oracleTimer?: ReturnType<typeof setInterval>;

  protected async resolveCurve(curve: Address): Promise<CurveInfo> {
    const pool = this.pools[curve];
    if (pool) return pool.info;
    const cached = this.curveInfoCache[curve];
    if (cached) return cached;
    let info: CurveStatic;
    try {
      [info] = await this.fetchCurveStatics([curve], 'latest');
    } catch (e) {
      throw new Error(
        `${this.dexKey}: cannot resolve curve ${curve}: ${
          (e as Error).message
        }`,
      );
    }
    if (
      !info ||
      !info.coin ||
      info.coin === NULL_ADDRESS ||
      (info.quoteType !== QuoteType.ETH && info.quoteType !== QuoteType.USDC)
    ) {
      throw new Error(`${this.dexKey}: unsupported or unknown curve ${curve}`);
    }
    const { graduated: _graduated, ...rest } = info;
    this.curveInfoCache[curve] = rest;
    return rest;
  }

  async updatePoolState(): Promise<void> {}

  async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    const token = tokenAddress.toLowerCase();
    const isQuote = isETHAddress(token) || this.dexHelper.config.isWETH(token);

    let curves: Address[];
    if (this.curveOfCoin[token]) {
      curves = [this.curveOfCoin[token]];
    } else if (isQuote) {
      curves = Object.keys(this.pools).filter(
        c => this.pools[c].info.quoteType === QuoteType.ETH,
      );
    } else {
      curves = Object.keys(this.pools).filter(
        c => this.pools[c].info.quoteToken === token,
      );
    }
    if (curves.length === 0) {
      // Pool tracker instances do not call initializePricing.
      const blockNumber = await this.dexHelper.provider.getBlockNumber();
      const all = await this.fetchAllCurves(blockNumber);
      const statics = await this.fetchCurveStatics(all, blockNumber);
      return this.topPoolsFromStatics(statics, token, isQuote, limit);
    }

    const result: PoolLiquidity[] = [];
    for (const curve of curves) {
      const pool = this.pools[curve];
      const state = pool.getStaleState() || (await pool.generateState());
      if (state.graduated) continue;
      result.push(await this.poolLiquidity(pool.info, state.realQuote, token));
    }
    return result
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  protected async topPoolsFromStatics(
    statics: CurveStatic[],
    token: Address,
    isQuote: boolean,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    const relevant = statics.filter(
      s =>
        !s.graduated &&
        s.quoteType !== QuoteType.STOCK &&
        (s.coin === token ||
          (isQuote && s.quoteType === QuoteType.ETH) ||
          s.quoteToken === token),
    );
    if (relevant.length === 0) return [];
    const realQuotes = await this.dexHelper.multiWrapper.aggregate<bigint>(
      relevant.map(s => ({
        target: s.curve,
        callData: curveIface.encodeFunctionData('realQuote'),
        decodeFunction: uint256ToBigInt,
      })),
    );
    const result = await Promise.all(
      relevant.map((s, i) => this.poolLiquidity(s, realQuotes[i], token)),
    );
    return result
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  protected async poolLiquidity(
    info: CurveInfo,
    realQuote: bigint,
    token: Address,
  ): Promise<PoolLiquidity> {
    const quoteDecimals = info.quoteType === QuoteType.ETH ? 18 : 6;
    const liquidityUSD = await this.dexHelper.getTokenUSDPrice(
      { address: info.quoteToken, decimals: quoteDecimals },
      realQuote,
    );
    const connectorTokens =
      token === info.coin
        ? info.quoteType === QuoteType.ETH
          ? [
              { address: ETHER_ADDRESS, decimals: 18 },
              {
                address:
                  this.dexHelper.config.data.wrappedNativeTokenAddress.toLowerCase(),
                decimals: 18,
              },
            ]
          : [{ address: info.quoteToken, decimals: quoteDecimals }]
        : [{ address: info.coin, decimals: 18 }];
    return {
      exchange: this.dexKey,
      address: info.curve,
      connectorTokens,
      // Only real quote can be paid out on sells.
      liquidityUSD,
    };
  }

  releaseResources(): AsyncOrSync<void> {
    if (this.oracleTimer) clearInterval(this.oracleTimer);
    this.oracleTimer = undefined;
  }
}
