import { Interface } from '@ethersproject/abi';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import {
  CACHE_PREFIX,
  ETHER_ADDRESS,
  Network,
  SwapSide,
} from '../../constants';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { IDex } from '../idex';
import {
  AdapterExchangeParam,
  Address,
  DexExchangeParam,
  ExchangePrices,
  NumberAsString,
  PoolLiquidity,
  PoolPrices,
  PoolReserves,
  PoolsStorage,
  PoolsStorageType,
  Token,
} from '../../types';
import { getBigIntPow, getDexKeysWithNetwork } from '../../utils';
import { SimpleExchange } from '../simple-exchange';
import {
  CORE_ADDRESS,
  EKUBO_V3_CONFIG,
  ROUTER_ADDRESS,
  YUL_ROUTER_ADDRESS,
  ZERO_SEED_LAUNCH_ADDRESS,
} from './config';
import { EkuboData } from './types';
import {
  convertParaSwapToEkubo,
  convertAndSortTokens,
  ekuboContracts,
  convertEkuboToParaSwap,
  NATIVE_TOKEN_ADDRESS,
} from './utils';

import { BigNumber } from 'ethers';
import { concat, hexDataLength, zeroPad } from 'ethers/lib/utils';
import RouterABI from '../../abi/ekubo-v3/mev-capture-router.json';
import { erc20Iface } from '../../lib/tokens/utils';
import { EkuboV3PoolManager } from './ekubo-v3-pool-manager';
import { ZeroSeedLaunchPool } from './pools/zero-seed-launch';
import { ExtensionType, extensionType } from './extension-type';
import { PoolConfig } from './pools/utils';
import {
  encodeForwardedSwapRoute,
  FORWARDED_SWAP_ROUTE_AMOUNT_OFFSET,
  MIN_INT128,
} from './yul-router';
import { uint8ToNumber } from '../../lib/decoders';
import { PoolsWriter, toReserves } from '../../lib/pools-storage';

// Storage descriptor: `k` is the pool's string id and the hash field.
type EkuboPoolDescriptor = { k: string; t0: Address; t1: Address };

// Ekubo Protocol https://ekubo.org/
export class EkuboV3 extends SimpleExchange implements IDex<EkuboData> {
  public static readonly dexKeysWithNetwork: {
    key: string;
    networks: Network[];
  }[] = getDexKeysWithNetwork(EKUBO_V3_CONFIG);

  public readonly hasConstantPriceLargeAmounts = false;
  public readonly needWrapNative = false;
  public readonly isFeeOnTransferSupported = false;

  public readonly routerIface;
  private readonly logger;
  private readonly config;

  private readonly poolManager;
  private readonly contracts;
  private readonly poolsWriter: PoolsWriter<EkuboPoolDescriptor>;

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
    this.config = EKUBO_V3_CONFIG[dexKey][network];

    this.contracts = ekuboContracts(dexHelper.provider);
    this.routerIface = new Interface(RouterABI);
    this.poolManager = new EkuboV3PoolManager(
      this.dexKey,
      this.logger,
      this.dexHelper,
      this.contracts,
      this.config.subgraphId,
    );
    this.poolsWriter = new PoolsWriter({
      cache: dexHelper.cache,
      key: `${CACHE_PREFIX}_${network}_${dexKey}_pools`.toLowerCase(),
      logger: this.logger,
      listPools: () => this.listPoolDescriptors(),
    });
  }

  public async initializePricing(blockNumber: number) {
    await this.poolManager.updatePools(blockNumber, true);
    // slaves price the traffic and serve pool reserves; they own the storage
    if (this.dexHelper.config.isSlave) this.poolsWriter.start();
  }

  releaseResources(): void {
    this.poolsWriter.release();
  }

  private *listPoolDescriptors(): Iterable<[string, EkuboPoolDescriptor]> {
    for (const [k, pool] of this.poolManager.poolsByString) {
      yield [
        k,
        {
          k,
          t0: convertEkuboToParaSwap(pool.key.token0).toLowerCase(),
          t1: convertEkuboToParaSwap(pool.key.token1).toLowerCase(),
        },
      ];
    }
  }

  public async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    _side: SwapSide,
    _blockNumber: number,
  ): Promise<string[]> {
    const [token0, token1] = convertAndSortTokens(srcToken, destToken);

    return Array.from(
      this.poolManager.poolsByBI
        .values()
        .filter(
          pool => pool.key.token0 === token0 && pool.key.token1 === token1,
        )
        .map(pool => pool.key.stringId),
    );
  }

  public async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<null | ExchangePrices<EkuboData>> {
    const pools = this.poolManager.getQuotePools(
      srcToken,
      destToken,
      limitPools,
    );

    const isExactOut = side === SwapSide.BUY;

    const amountToken = isExactOut ? destToken : srcToken;
    const amountTokenAddress = convertParaSwapToEkubo(amountToken.address);
    const unitAmount = getBigIntPow(amountToken.decimals);

    const token1 = convertAndSortTokens(srcToken, destToken)[1];

    const exchangePrices = [];

    // eslint-disable-next-line no-restricted-syntax
    poolLoop: for (const pool of pools) {
      const poolId = pool.key.stringId;

      // Launch hops execute through the Yul router, which rejects call data
      // with trailing bytes. The executors append a token address that is
      // missing from the call data, which is always the case for native ETH
      // (encoded as the zero address), so native-quote launches cannot be
      // executed yet.
      if (
        pool instanceof ZeroSeedLaunchPool &&
        pool.key.token0 === NATIVE_TOKEN_ADDRESS
      )
        continue;

      try {
        // Fees decay even in blocks without pool logs. Pin Core, the immutable
        // schedule and the timestamp before producing any launch price.
        if (pool instanceof ZeroSeedLaunchPool)
          await pool.updateState(blockNumber);
        const quotes = [];
        const skipAheadMap: Record<string, number> = {};

        for (const amount of [unitAmount, ...amounts]) {
          const inputAmount = isExactOut ? -amount : amount;

          const quote = pool.quote(
            inputAmount,
            amountTokenAddress,
            blockNumber,
          );

          if (quote.consumedAmount !== inputAmount) {
            this.logger.debug(
              `Pool ${poolId} doesn't have enough liquidity to support swap of ${amount} ${
                amountToken.symbol ?? amountToken.address
              }`,
            );

            // There doesn't seem to be a way to skip just this one price.
            // Anyway, this pool is probably not the right one if it has such thin liquidity.
            continue poolLoop;
          }

          quotes.push(quote);
          skipAheadMap[amount.toString()] = quote.skipAhead;
        }

        const [unitQuote, ...otherQuotes] = quotes;

        exchangePrices.push({
          prices: otherQuotes.map(quote => quote.calculatedAmount),
          unit: unitQuote.calculatedAmount,
          data: {
            poolKeyAbi: pool.key.toAbi(),
            isToken1: amountTokenAddress === token1,
            skipAhead: skipAheadMap,
          },
          poolIdentifiers: [poolId],
          exchange: this.dexKey,
          gasCost: otherQuotes.map(quote => quote.gasConsumed),
        });
      } catch (err) {
        this.logger.error('Quote error:', err);
        continue;
      }
    }

    return exchangePrices;
  }

  public getDexParam(
    _srcToken: Address,
    _destToken: Address,
    srcAmount: NumberAsString,
    destAmount: NumberAsString,
    recipient: Address,
    data: EkuboData,
    side: SwapSide,
    _executorAddress: Address,
  ): DexExchangeParam {
    const amount = BigInt(side === SwapSide.BUY ? `-${destAmount}` : srcAmount);

    return extensionType(
      PoolConfig.fromCompressed(BigInt(data.poolKeyAbi.config)).extension,
    ) === ExtensionType.ZeroSeedLaunch
      ? this.getZeroSeedLaunchDexParam(amount, recipient, data)
      : this.getRouterDexParam(side, srcAmount, destAmount, recipient, data);
  }

  private getRouterDexParam(
    side: SwapSide,
    srcAmount: NumberAsString,
    destAmount: NumberAsString,
    recipient: Address,
    data: EkuboData,
  ): DexExchangeParam {
    const amount = BigInt(side === SwapSide.BUY ? `-${destAmount}` : srcAmount);
    const amountStr = (
      side === SwapSide.SELL ? srcAmount : destAmount
    ).toString();

    const isToken1AndSkipAhead = zeroPad(
      BigNumber.from(data.skipAhead[amountStr] ?? 0).toHexString(),
      4,
    );
    if (data.isToken1) {
      isToken1AndSkipAhead[0] |= 0x80;
    }

    const params = concat([
      '0x000000000000000000000000', // No sqrt ratio limit
      zeroPad(BigNumber.from(amount).toTwos(128).toHexString(), 16),
      isToken1AndSkipAhead,
    ]);

    return {
      needWrapNative: this.needWrapNative,
      exchangeData: this.routerIface.encodeFunctionData(
        'swapAllowPartialFill((address,address,bytes32),bytes32,address)',
        [data.poolKeyAbi, params, recipient],
      ),
      sendEthButSupportsInsertFromAmount: true,
      targetExchange: ROUTER_ADDRESS,
      dexFuncHasRecipient: true,
      returnAmountPos: undefined,
      amountsPacked128: true,
    };
  }

  // The launch extension refuses direct Core swaps; the Yul router forwards
  // the swap to it through `Core.forward`. Partial fills revert, so an
  // execution either matches the full-fill quote or leaves no balance behind.
  private getZeroSeedLaunchDexParam(
    amount: bigint,
    recipient: Address,
    data: EkuboData,
  ): DexExchangeParam {
    const { token0, token1 } = data.poolKeyAbi;
    const [specifiedToken, calculatedToken] = data.isToken1
      ? [token1, token0]
      : [token0, token1];
    const amountStr = (amount < 0n ? -amount : amount).toString();

    const exchangeData = encodeForwardedSwapRoute({
      specifiedToken: BigInt(specifiedToken),
      calculatedToken: BigInt(calculatedToken),
      specifiedAmount: amount,
      // Augustus enforces the minimum output or maximum input
      calculatedAmountThreshold: amount < 0n ? MIN_INT128 : 0n,
      recipient,
      forwardee: BigInt(ZERO_SEED_LAUNCH_ADDRESS),
      poolKey: data.poolKeyAbi,
      skipAhead: data.skipAhead[amountStr] ?? 0,
      allowPartial: false,
    });

    return {
      needWrapNative: this.needWrapNative,
      exchangeData,
      sendEthButSupportsInsertFromAmount: true,
      targetExchange: YUL_ROUTER_ADDRESS,
      dexFuncHasRecipient: true,
      returnAmountPos: undefined,
      amountsPacked128: true,
      // The executor writes the input amount it holds into the low 128 bits
      // of the word at this position. On exact input that is the route's
      // specified amount. On exact output the only amount is the negated
      // output, which must stay: point past the end, where nothing is written.
      insertFromAmountPos:
        amount > 0n
          ? FORWARDED_SWAP_ROUTE_AMOUNT_OFFSET - 16
          : hexDataLength(exchangeData),
    };
  }

  public async updatePoolState() {
    const blockNumber = await this.dexHelper.provider.getBlockNumber();
    await this.poolManager.updatePools(blockNumber, false);

    const tokenAddresses = new Set<string>();
    for (const pool of this.poolManager.poolsByBI.values()) {
      tokenAddresses.add(convertEkuboToParaSwap(pool.key.token0).toLowerCase());
      tokenAddresses.add(convertEkuboToParaSwap(pool.key.token1).toLowerCase());
    }

    if (!tokenAddresses.size) return;

    const calls = Array.from(tokenAddresses).map(tokenAddress => ({
      target: tokenAddress,
      callData: erc20Iface.encodeFunctionData('decimals'),
      decodeFunction: uint8ToNumber,
    }));

    const results = await this.dexHelper.multiWrapper.tryAggregate(
      false,
      calls,
      blockNumber,
    );

    Array.from(tokenAddresses).forEach((address, i) => {
      const result = results[i];
      if (result.success) {
        this.decimals[address] = result.returnData;
      }
    });
  }

  getPoolsStorage(): PoolsStorage {
    return {
      key: this.poolsWriter.key,
      type: PoolsStorageType.RedisHash,
      fieldInValue: true,
    };
  }

  // Every pool lives in the shared core contract, so per-pool balances cannot
  // be read on-chain: reserves are the pool's virtual TVL from in-memory
  // state and pools without usable state are skipped.
  getPoolReserves(pools: string[] = []): PoolReserves[] {
    const result: PoolReserves[] = [];
    const seen = new Set<string>();
    for (const raw of pools) {
      let k: unknown;
      try {
        k = JSON.parse(raw)?.k;
      } catch (e) {
        continue;
      }
      if (typeof k !== 'string' || seen.has(k)) continue;
      seen.add(k);

      const pool = this.poolManager.poolsByString.get(k);
      if (!pool || pool.isInvalid()) continue;
      let tvl: [bigint, bigint];
      try {
        tvl = pool.computeTvl();
      } catch (e) {
        continue;
      }
      result.push({
        dex: this.dexKey,
        id: k,
        address: CORE_ADDRESS.toLowerCase(),
        reserves: toReserves(
          [
            convertEkuboToParaSwap(pool.key.token0),
            convertEkuboToParaSwap(pool.key.token1),
          ],
          tvl,
        ),
      });
    }
    return result;
  }

  public async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    tokenAddress = tokenAddress.toLowerCase();

    const poolsTokenTvls = (
      await Promise.all(
        this.poolManager.poolsByBI.values().map(async pool => {
          try {
            const tokenPair = [
              convertEkuboToParaSwap(pool.key.token0),
              convertEkuboToParaSwap(pool.key.token1),
            ];

            if (!tokenPair.includes(tokenAddress)) {
              return null;
            }

            const tvls = pool.computeTvl();

            const [token0Tvl, token1Tvl] = tokenPair.map((tokenAddress, i) => {
              const decimals = this.decimals[tokenAddress.toLowerCase()];
              if (typeof decimals === 'undefined') {
                return null;
              }

              return {
                tvl: tvls[i],
                address: tokenAddress,
                decimals,
              };
            });

            if (token0Tvl === null || token1Tvl === null) {
              return null;
            }

            return {
              pool,
              token0Tvl,
              token1Tvl,
            };
          } catch (err) {
            this.logger.error(
              `TVL computation for pool ${pool.key.stringId} failed: ${err}`,
            );
            return null;
          }
        }),
      )
    ).filter(res => res !== null);

    const usdTvls = await this.dexHelper.getUsdTokenAmounts(
      poolsTokenTvls.flatMap(({ token0Tvl, token1Tvl }) => [
        [token0Tvl.address, token0Tvl.tvl],
        [token1Tvl.address, token1Tvl.tvl],
      ]),
    );

    const poolLiquidities: PoolLiquidity[] = poolsTokenTvls.map(
      ({ token0Tvl, token1Tvl }, i) => {
        const [token0UsdTvl, token1UsdTvl] = usdTvls.slice(i * 2, i * 2 + 2);

        const [connector, thisLiquidityUSD, connectorLiquidityUsd] =
          token0Tvl.address === tokenAddress
            ? [token1Tvl, token0UsdTvl, token1UsdTvl]
            : [token0Tvl, token1UsdTvl, token0UsdTvl];

        return {
          exchange: this.dexKey,
          address: CORE_ADDRESS,
          connectorTokens: [
            {
              address: connector.address,
              decimals: connector.decimals,
              liquidityUSD: connectorLiquidityUsd,
            },
          ],
          liquidityUSD: thisLiquidityUSD,
        };
      },
    );

    poolLiquidities
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .splice(limit, Infinity);

    return poolLiquidities;
  }

  // LEGACY
  public getAdapters(
    _side: SwapSide,
  ): { name: string; index: number }[] | null {
    return null;
  }

  public getCalldataGasCost(
    _poolPrices: PoolPrices<EkuboData>,
  ): number | number[] {
    // swapAllowPartialFill((address,address,bytes32),bytes32,address)
    return (
      CALLDATA_GAS_COST.DEX_OVERHEAD +
      // poolKey.token0
      CALLDATA_GAS_COST.ADDRESS +
      // poolKey.token1
      CALLDATA_GAS_COST.ADDRESS +
      // poolKey.config (bytes32)
      CALLDATA_GAS_COST.FULL_WORD +
      // swap parameters (bytes32)
      CALLDATA_GAS_COST.FULL_WORD +
      // recipient
      CALLDATA_GAS_COST.ADDRESS
    );
  }

  // LEGACY
  public getAdapterParam(
    _srcToken: string,
    _destToken: string,
    _srcAmount: string,
    _destAmount: string,
    _data: EkuboData,
    _side: SwapSide,
  ): AdapterExchangeParam {
    return {
      targetExchange: this.dexKey,
      payload: '',
      networkFee: '0',
    };
  }
}
