import { Interface } from '@ethersproject/abi';
import { AsyncOrSync } from 'ts-essentials';
import {
  Token,
  Address,
  ExchangePrices,
  PoolPrices,
  AdapterExchangeParam,
  PoolLiquidity,
  Logger,
  NumberAsString,
  DexExchangeParam,
  GetDexParamOptions,
  TransferFeeParams,
  PoolReserves,
} from '../../types';
import {
  SwapSide,
  Network,
  DEST_TOKEN_PARASWAP_TRANSFERS,
  SRC_TOKEN_PARASWAP_TRANSFERS,
} from '../../constants';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import { getDexKeysWithNetwork, getBigIntPow } from '../../utils';
import { IDex } from '../../dex/idex';
import { IDexHelper } from '../../dex-helper/idex-helper';
import { OSwapData, OSwapPool, OSwapPoolState } from './types';
import {
  SimpleExchange,
  getLocalDeadlineAsFriendlyPlaceholder,
} from '../simple-exchange';
import { OSwapConfig, Adapters, OSWAP_GAS_COST } from './config';
import { OSwapEventPool } from './oswap-pool';
import { OSwapMultiAssetPool } from './oswap-multi-asset-pool';
import OSwapABI from '../../abi/oswap/oswap.abi.json';
import { extractReturnAmountPosition } from '../../executor/utils';
import { applyTransferFee } from '../../lib/token-transfer-fee';
import {
  PoolReservesNotReadyError,
  toReserves,
} from '../../lib/pools-storage/reserves';

export class OSwap extends SimpleExchange implements IDex<OSwapData> {
  readonly eventPools: { [id: string]: OSwapEventPool } = {};

  readonly hasConstantPriceLargeAmounts = false;

  // This may change in the future, but currently OSwap does not support native ETH.
  readonly needWrapNative = true;

  readonly isFeeOnTransferSupported = true;

  public static dexKeysWithNetwork: { key: string; networks: Network[] }[] =
    getDexKeysWithNetwork(OSwapConfig);

  logger: Logger;

  readonly iOSwap: Interface;

  readonly pools: OSwapPool[];

  constructor(
    readonly network: Network,
    readonly dexKey: string,
    readonly dexHelper: IDexHelper,
    protected adapters = Adapters[network] || {},
  ) {
    super(dexHelper, dexKey);
    this.logger = dexHelper.getLogger(dexKey);
    this.iOSwap = new Interface(OSwapABI);

    this.pools = OSwapConfig[dexKey][network].pools;

    // Create an OSwapEventPool per pool, to track each pool's state by subscribing to on-chain events.
    for (const pool of this.pools) {
      const Pool = pool.multiAsset ? OSwapMultiAssetPool : OSwapEventPool;
      this.eventPools[pool.id] = new Pool(
        dexKey,
        pool,
        network,
        dexHelper,
        this.logger,
      );
    }
  }

  // Returns the list of contract adapters (name and index)
  // for a buy/sell. Return null if there are no adapters.
  getAdapters(side: SwapSide): { name: string; index: number }[] | null {
    return null;
  }

  // Returns the pool matching the specified token pair or null if none found.
  // Kept for callers that need the first pool; pricing considers every matching pool.
  getPoolByTokenPair(srcToken: Token, destToken: Token): OSwapPool | null {
    const srcAddress = srcToken.address.toLowerCase();
    const destAddress = destToken.address.toLowerCase();

    // A pair must have 2 different tokens.
    if (srcAddress === destAddress) return null;

    for (const pool of this.pools) {
      if (
        (srcAddress === pool.token0 && destAddress === pool.token1) ||
        (srcAddress === pool.token1 && destAddress === pool.token0)
      ) {
        return pool;
      }
    }
    return null;
  }

  getPoolById(id: string): OSwapPool | null {
    for (const pool of this.pools) {
      if (pool.id === id) return pool;
    }
    return null;
  }

  // Returns a list of pool using the token.
  getPoolsByTokenAddress(tokenAddress: Address): OSwapPool[] {
    const address = tokenAddress.toLowerCase();
    let pools: OSwapPool[] = [];
    for (const pool of this.pools) {
      if (address === pool.token0 || address === pool.token1) {
        pools.push(pool);
      }
    }
    return pools;
  }

  // Returns the list of pool identifiers that can be used
  // for a given swap. poolIdentifiers must be unique
  // across DEXes. It is recommended to use
  // ${dexKey}_${poolAddress} as a poolIdentifier
  async getPoolIdentifiers(
    srcToken: Token,
    destToken: Token,
    side: SwapSide,
    blockNumber: number,
  ): Promise<string[]> {
    return this.pools
      .filter(
        pool =>
          (srcToken.address.toLowerCase() === pool.token0 &&
            destToken.address.toLowerCase() === pool.token1) ||
          (srcToken.address.toLowerCase() === pool.token1 &&
            destToken.address.toLowerCase() === pool.token0),
      )
      .map(pool => pool.id);
  }

  // Convert amount using pool-specific logic.
  // For ERC4626 pools, uses convertToAssets/convertToShares calculated locally.
  // For other pools, returns the amount as-is.
  convertAmount(
    pool: OSwapPool,
    from: Address,
    amount: bigint,
    state: OSwapPoolState,
  ): bigint {
    const erc4626 = pool.erc4626;

    if (erc4626) {
      // Use ERC4626 conversion formula matching Solidity _convert function.
      if (!state.totalAssets || !state.totalShares) {
        this.logger.error(
          `convertAmount: Missing ERC4626 state for pool ${pool.id}`,
        );
        return 0n;
      }

      const totalAssets = BigInt(state.totalAssets);
      const totalShares = BigInt(state.totalShares);

      if (totalAssets === 0n || totalShares === 0n) {
        return 0n;
      }

      const fromAddress = from.toLowerCase();
      const isFromAsset = fromAddress === erc4626.assetToken.toLowerCase();
      const isFromVault = fromAddress === erc4626.vaultToken.toLowerCase();

      if (!isFromAsset && !isFromVault) {
        this.logger.error(
          `convertAmount: Token ${from} not in ERC4626 pool ${pool.id}`,
        );
        return 0n;
      }

      if (isFromAsset) {
        return (amount * totalShares) / totalAssets;
      }

      return (amount * totalAssets) / totalShares;
    }

    return amount;
  }

  // Sell: Given "amount" of "from" token, how much of "to" token will be received by the trader.
  // Buy: Given "amount" of "dest" token, how much of "to" token is required from the trader.
  // Note: OSwap traderate is at precision 36.
  private calcPrice(
    pool: OSwapPool,
    state: OSwapPoolState,
    from: Token,
    amount: bigint,
    side: SwapSide,
    checkLiquidity = true,
  ): bigint {
    // For BUY side, amount represents the destination token amount, so we need to convert
    // based on the destination token direction, not the source token.
    // For SELL side, amount represents the source token amount, so we convert based on from.
    let convertedAmount: bigint;
    if (side === SwapSide.BUY && pool.erc4626) {
      // For BUY side on ERC4626 pools, amount is destToken amount.
      // Convert the opposite direction to keep pricing in the source units.
      const fromAddress = from.address.toLowerCase();
      const assetToken = pool.erc4626.assetToken.toLowerCase();
      const vaultToken = pool.erc4626.vaultToken.toLowerCase();

      const tokenToConvert =
        fromAddress === assetToken ? vaultToken : assetToken;
      convertedAmount = this.convertAmount(pool, tokenToConvert, amount, state);
    } else {
      // For SELL side, amount is from token, convert normally
      convertedAmount = this.convertAmount(pool, from.address, amount, state);
    }

    const rate =
      from.address.toLowerCase() === pool.token0
        ? BigInt(state.traderate0)
        : BigInt(state.traderate1);

    let price: bigint;

    if (side === SwapSide.SELL) {
      price = (convertedAmount * rate) / getBigIntPow(36);
    } else {
      if (convertedAmount === 0n) {
        price = 0n;
      } else {
        price = (convertedAmount * getBigIntPow(36)) / rate + 3n;
      }
    }

    if (
      checkLiquidity &&
      !this.hasEnoughLiquidity(pool, state, from, amount, price, side)
    ) {
      return 0n;
    }

    return price;
  }

  // Returns true if the pool has enough liquidity for the swap. False otherwise.
  hasEnoughLiquidity(
    pool: OSwapPool,
    state: OSwapPoolState,
    from: Token,
    amount: bigint,
    needed: bigint,
    side: SwapSide,
  ): boolean {
    const fromLiquidity = from.address.toLowerCase() === pool.token0;
    const output = side === SwapSide.SELL ? needed : amount;
    if (fromLiquidity) return output <= BigInt(state.balance1);
    const outstanding =
      BigInt(state.withdrawsQueued) - BigInt(state.withdrawsClaimed);
    const reserved = outstanding > 0n ? outstanding : 0n;
    return output + reserved <= BigInt(state.balance0);
  }

  // Returns pool prices for amounts.
  // If limitPools is defined only pools in limitPools
  // should be used. If limitPools is undefined then
  // any pool can be used.
  async getPricesVolume(
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
    transferFees: TransferFeeParams = {
      srcFee: 0,
      destFee: 0,
      srcDexFee: 0,
      destDexFee: 0,
    },
  ): Promise<null | ExchangePrices<OSwapData>> {
    const ids = await this.getPoolIdentifiers(
      srcToken,
      destToken,
      side,
      blockNumber,
    );
    const results = await Promise.all(
      ids
        .filter(id => !limitPools || limitPools.includes(id))
        .map(id =>
          this.getPricesVolumeForPool(
            this.getPoolById(id)!,
            srcToken,
            destToken,
            amounts,
            side,
            blockNumber,
            transferFees,
          ),
        ),
    );
    const prices = results.flatMap(result => result ?? []);
    return prices.length ? prices : null;
  }

  private async getPricesVolumeForPool(
    pool: OSwapPool,
    srcToken: Token,
    destToken: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    transferFees: TransferFeeParams,
  ): Promise<null | ExchangePrices<OSwapData>> {
    try {
      const eventPool = this.eventPools[pool.id];

      if (!eventPool) {
        this.logger.error(`OSwap pool ${pool.id}: No EventPool found.`);

        return null;
      }

      const state = await eventPool.getStateOrGenerate(blockNumber);

      // Calculate the prices
      const unitAmount = getBigIntPow(
        side === SwapSide.SELL ? srcToken.decimals : destToken.decimals,
      );
      let unitPrice = pool.multiAsset
        ? 0n
        : this.calcPrice(pool, state, srcToken, unitAmount, side, false);

      let prices = pool.multiAsset
        ? []
        : amounts.map(amount =>
            this.calcPrice(pool, state, srcToken, amount, side),
          );

      if (eventPool instanceof OSwapMultiAssetPool) {
        [unitPrice, ...prices] = await eventPool.prices(
          state,
          srcToken.address.toLowerCase() === pool.token0,
          [unitAmount, ...amounts],
          side,
          blockNumber,
        );
      }

      const [unitPriceWithFee, ...pricesWithFee] = applyTransferFee(
        [unitPrice, ...prices],
        side,
        side === SwapSide.SELL ? transferFees.srcFee : transferFees.destFee,
        side === SwapSide.SELL
          ? SRC_TOKEN_PARASWAP_TRANSFERS
          : DEST_TOKEN_PARASWAP_TRANSFERS,
      );

      return [
        {
          prices: pricesWithFee,
          unit: unitPriceWithFee,
          data: {
            pool: pool.address,
            path: [srcToken.address, destToken.address],
          },
          exchange: this.dexKey,
          poolIdentifiers: [pool.id],
          gasCost: OSWAP_GAS_COST,
          poolAddresses: [pool.address],
        },
      ];
    } catch (e) {
      this.logger.error(
        `Error_getPricesVolume ${srcToken.address || srcToken.symbol}, ${
          destToken.address || destToken.symbol
        }, ${side}:`,
        e,
      );

      return null;
    }
  }

  // Returns estimated gas cost of calldata for this DEX in multiSwap
  getCalldataGasCost(poolPrices: PoolPrices<OSwapData>): number | number[] {
    return (
      CALLDATA_GAS_COST.DEX_OVERHEAD +
      // ParentStruct header
      CALLDATA_GAS_COST.OFFSET_SMALL +
      // ParentStruct -> path[] header
      CALLDATA_GAS_COST.OFFSET_SMALL +
      // ParentStruct -> path length
      CALLDATA_GAS_COST.LENGTH_SMALL +
      // ParentStruct -> path[0]
      CALLDATA_GAS_COST.ADDRESS +
      // ParentStruct -> path[1]
      CALLDATA_GAS_COST.ADDRESS +
      // ParentStruct -> receiver header
      CALLDATA_GAS_COST.OFFSET_SMALL +
      // ParentStruct -> receiver
      CALLDATA_GAS_COST.ADDRESS
    );
  }

  // Encode params required by the exchange adapter
  // Used for multiSwap, buy & megaSwap
  getAdapterParam(
    srcToken: string,
    destToken: string,
    srcAmount: string,
    destAmount: string,
    data: OSwapData,
    side: SwapSide,
  ): AdapterExchangeParam {
    return {
      targetExchange: data.pool,
      payload: '',
      networkFee: '0',
    };
  }

  // Encode call data used by simpleSwap like routers
  // Used for simpleSwap & simpleBuy
  getDexParam(
    srcToken: Address,
    destToken: Address,
    srcAmount: NumberAsString,
    destAmount: NumberAsString,
    recipient: Address,
    data: OSwapData,
    side: SwapSide,
    executorAddress: Address,
    options?: GetDexParamOptions,
  ): DexExchangeParam {
    let method: string;
    let args: any;
    let returnAmountPos: number | undefined = undefined;
    const deadline = getLocalDeadlineAsFriendlyPlaceholder(
      options?.nowTimestampMs,
    );

    if (side === SwapSide.SELL) {
      method = 'swapExactTokensForTokens';
      returnAmountPos = extractReturnAmountPosition(
        this.iOSwap,
        method,
        'amounts',
        1,
      );
      args = [srcAmount, destAmount, data.path, recipient, deadline];
    } else {
      method = 'swapTokensForExactTokens';
      args = [destAmount, srcAmount, data.path, recipient, deadline];
    }

    const swapData = this.iOSwap.encodeFunctionData(method, args);

    return {
      needWrapNative: this.needWrapNative,
      dexFuncHasRecipient: true,
      exchangeData: swapData,
      targetExchange: data.pool,
      returnAmountPos,
    };
  }

  // This is called once before getTopPoolsForToken is
  // called for multiple tokens. This can be helpful to
  // update common state required for calculating
  // getTopPoolsForToken. It is optional for a DEX
  // to implement this
  async updatePoolState(): Promise<void> {
    const blockNumber = await this.dexHelper.web3Provider.eth.getBlockNumber();
    await Promise.all(
      Object.values(this.eventPools).map(async pool => {
        const state = await pool.generateState(blockNumber);
        pool.setState(state, blockNumber);
      }),
    );
  }

  // Pool state is created lazily on first pricing, so pools this instance
  // has not priced yet are generated once here; a pool that fails to
  // generate is skipped without affecting the others.
  async getPoolReserves(): Promise<PoolReserves[]> {
    const missing = this.pools
      .map(pool => this.eventPools[pool.id])
      .filter(eventPool => eventPool && !eventPool.getStaleState());
    if (missing.length > 0) {
      const blockNumber =
        await this.dexHelper.web3Provider.eth.getBlockNumber();
      await Promise.all(
        missing.map(async eventPool => {
          try {
            const state = await eventPool.generateState(blockNumber);
            eventPool.setState(state, blockNumber);
          } catch (e) {
            this.logger.warn(
              `${this.dexKey}: failed to generate state for ${eventPool.name}`,
              e,
            );
          }
        }),
      );
    }
    return this.pools.flatMap(pool => {
      const eventPool = this.eventPools[pool.id];
      const state = eventPool?.isInvalid() ? null : eventPool?.getStaleState();
      if (!state) {
        throw new PoolReservesNotReadyError(
          this.dexKey,
          `no state for ${pool.id}`,
        );
      }
      return [
        {
          dex: this.dexKey,
          id: pool.multiAsset ? pool.id : pool.address,
          address: pool.address,
          reserves: toReserves(
            [pool.token0, pool.token1],
            pool.multiAsset
              ? [
                  state.paused
                    ? 0n
                    : this.minReserve(
                        state.balance0,
                        state.buyLiquidityRemaining!,
                      ),
                  state.paused
                    ? 0n
                    : this.minReserve(
                        state.balance1,
                        state.sellLiquidityRemaining!,
                      ),
                ]
              : [BigInt(state.balance0), BigInt(state.balance1)],
          ),
        },
      ];
    });
  }

  private minReserve(balance: string, limit: string): bigint {
    return BigInt(balance) < BigInt(limit) ? BigInt(balance) : BigInt(limit);
  }

  // Returns a list of top pools based on liquidity. Max
  // limit number pools should be returned.
  async getTopPoolsForToken(
    tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    // Get the list of pools using the token.
    const pools = this.getPoolsByTokenAddress(tokenAddress);
    if (!pools.length) return [];

    const tokenAmounts: [string, bigint | null][] = [];
    const validPools: OSwapPool[] = [];

    for (const pool of pools) {
      const eventPool = this.eventPools[pool.id];
      const state = eventPool.getStaleState();
      if (!state) continue;

      validPools.push(pool);
      tokenAmounts.push(
        [pool.token0, BigInt(state.balance0)],
        [pool.token1, BigInt(state.balance1)],
      );
    }

    if (!validPools.length) return [];

    const usdAmounts = await this.dexHelper.getUsdTokenAmounts(tokenAmounts);

    return validPools
      .map((pool, i) => ({
        exchange: this.dexKey,
        address: pool.address,
        connectorTokens: [
          pool.token0 === tokenAddress.toLowerCase()
            ? { address: pool.token1, decimals: pool.token1Decimals ?? 18 }
            : { address: pool.token0, decimals: pool.token0Decimals ?? 18 },
        ],
        liquidityUSD: usdAmounts[i * 2] + usdAmounts[i * 2 + 1],
      }))
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  // This is optional function in case if your implementation has acquired any resources
  // you need to release for graceful shutdown. For example, it may be any interval timer
  releaseResources(): AsyncOrSync<void> {}
}
