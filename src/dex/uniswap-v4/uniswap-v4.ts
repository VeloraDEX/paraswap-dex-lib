import {
  AdapterExchangeParam,
  Address,
  DexExchangeParam,
  ExchangePrices,
  NumberAsString,
  PoolLiquidity,
  PoolPrices,
  Token,
} from '../../types';
import { Logger } from 'log4js';
import { ETHER_ADDRESS, Network, NULL_ADDRESS } from '../../constants';
import { IDexHelper } from '../../dex-helper';
import { getDexKeysWithNetwork, isETHAddress } from '../../utils';
import { IDex } from '../idex';
import { SimpleExchange } from '../simple-exchange';
import { UniswapV4Config, UniswapV4PoolsList } from './config';
import {
  Pool,
  PoolPairsInfo,
  SubgraphConnectorPool,
  UniswapV4Data,
} from './types';
import { BytesLike } from 'ethers';
import * as CALLDATA_GAS_COST from '../../calldata-gas-cost';
import QuoterAbi from '../../abi/uniswap-v4/quoter.abi.json';
import { BI_POWS } from '../../bigint-constants';
import { Interface } from '@ethersproject/abi';
import { generalDecoder } from '../../lib/decoders';
import { MultiResult } from '../../lib/multi-wrapper';
import {
  swapExactInputCalldata,
  swapExactInputSingleCalldata,
  swapExactOutputCalldata,
  swapExactOutputSingleCalldata,
  getPrefundedAmountPosition,
} from './encoder';
import { UniswapV4PoolManager } from './uniswap-v4-pool-manager';
import { DeepReadonly } from 'ts-essentials';
import { PoolState } from './types';
import { uniswapV4PoolMath } from './contract-math/uniswap-v4-pool-math';
import { SwapSide } from '@paraswap/core';
import { queryAvailablePoolsForToken } from './subgraph';
import _ from 'lodash';
import { UNISWAPV4_EFFICIENCY_FACTOR } from './constants';
import { PoolsRegistryHashKey } from '../uniswap-v3/uniswap-v3';
import { calculateTotalPoolLiquidity } from './liquidity';
import { IBaseHook, isExternalLiquidityHook } from './hooks/types';

export class UniswapV4 extends SimpleExchange implements IDex<UniswapV4Data> {
  readonly hasConstantPriceLargeAmounts = false;

  // to prevent wrap/unwrap on v6 contract level, because we are doing wrap/unwrap on UniV4 Router level, check tx encoder for details
  needWrapNative = false;

  logger: Logger;
  protected quoterIface: Interface;

  private poolManager: UniswapV4PoolManager;

  public static dexKeysWithNetwork: { key: string; networks: Network[] }[] =
    getDexKeysWithNetwork(UniswapV4Config);

  private wethAddress: string;
  private supportedHooks: IBaseHook[] = [];

  constructor(
    protected network: Network,
    dexKey: string,
    protected dexHelper: IDexHelper,
    protected routerAddress = UniswapV4Config[dexKey][network].router,
    protected quoterAddress = UniswapV4Config[dexKey][network].quoter,
    protected poolManagerAddress = UniswapV4Config[dexKey][network].poolManager,
  ) {
    super(dexHelper, dexKey);
    this.logger = dexHelper.getLogger(dexKey);
    this.quoterIface = new Interface(QuoterAbi);

    this.wethAddress =
      this.dexHelper.config.data.wrappedNativeTokenAddress.toLowerCase();

    const dexConfig = UniswapV4Config[dexKey][network];
    this.supportedHooks =
      dexConfig.supportedHooks?.map(
        Hook => new Hook(this.dexHelper, network, this.logger),
      ) ?? [];

    this.poolManager = new UniswapV4PoolManager(
      dexHelper,
      dexKey,
      network,
      dexConfig,
      this.supportedHooks,
      this.logger,
      this.cacheStateKey,
    );
  }

  async initializePricing(blockNumber: number) {
    await this.poolManager.initialize(blockNumber);

    await Promise.all(
      this.supportedHooks.map(async hook => {
        await hook.initialize(blockNumber);
      }),
    );
  }

  async addMasterPool(poolKey: string, blockNumber: number): Promise<boolean> {
    const _pairs = await this.dexHelper.cache.hget(
      PoolsRegistryHashKey,
      `${this.cacheStateKey}_${poolKey}`,
    );
    if (!_pairs) {
      this.logger.warn(
        `${this.dexKey}: did not find poolConfig in for key ${PoolsRegistryHashKey} ${this.cacheStateKey}_${poolKey}`,
      );
      return false;
    }

    const poolInfo: PoolPairsInfo = JSON.parse(_pairs);
    const pool = await this.poolManager.getEventPool(
      poolInfo.poolId,
      blockNumber,
    );

    return Boolean(pool);
  }

  async getPoolIdentifiers(
    from: Token,
    to: Token,
    side: SwapSide,
    blockNumber: number,
  ): Promise<string[]> {
    const pools = await this.poolManager.getAvailablePoolsForPair(
      from.address.toLowerCase(),
      to.address.toLowerCase(),
      blockNumber,
    );

    const poolIds = await Promise.all(
      pools.map(async pool => {
        const hook = this.poolManager.getExternalLiquidityHook(pool.key.hooks);
        if (hook) {
          if (side === SwapSide.BUY) return null;
          const reserves = await hook.getReserves(pool.id, blockNumber);
          return reserves &&
            reserves[this.isZeroForOne(from.address, pool) ? 1 : 0] > 0n
            ? pool.id
            : null;
        }
        return (
          (await this.poolManager.getEventPool(pool.id, blockNumber))?.poolId ??
          null
        );
      }),
    );

    return poolIds.filter(id => id !== null);
  }

  private isZeroForOne(fromAddress: Address, pool: Pool): boolean {
    const from = fromAddress.toLowerCase();
    const currency0 = pool.key.currency0;
    return (
      from === currency0 ||
      (isETHAddress(from) &&
        (currency0 === NULL_ADDRESS || currency0 === this.wethAddress)) ||
      (from === this.wethAddress && currency0 === NULL_ADDRESS)
    );
  }

  protected _getOutputs(
    pool: Pool,
    state: DeepReadonly<PoolState>,
    amounts: bigint[],
    zeroForOne: boolean,
    side: SwapSide,
    hook?: IBaseHook,
  ): bigint[] | null {
    try {
      const outputsResult = uniswapV4PoolMath.queryOutputs(
        pool,
        state,
        amounts,
        zeroForOne,
        side,
        hook,
      );

      if (
        outputsResult !== null &&
        side === SwapSide.BUY &&
        outputsResult[outputsResult?.length - 1] === 0n
      ) {
        return null;
      }

      return outputsResult;
    } catch (e) {
      this.logger.debug(
        `${this.dexKey}: received error in _getOutputs while calculating outputs`,
        e,
      );
      return null;
    }
  }

  async getPricesVolume(
    from: Token,
    to: Token,
    amounts: bigint[],
    side: SwapSide,
    blockNumber: number,
    limitPools?: string[],
  ): Promise<ExchangePrices<UniswapV4Data> | null> {
    const pools: Pool[] = await this.poolManager.getAvailablePoolsForPair(
      from.address.toLowerCase(),
      to.address.toLowerCase(),
      blockNumber,
    );

    const availablePools =
      limitPools?.filter(t => pools.find(p => p.id === t)) ??
      pools.map(t => t.id);

    const pricesPromises = availablePools.map(async poolId => {
      const pool = pools.find(p => p.id === poolId)!;

      const zeroForOne = this.isZeroForOne(from.address, pool);
      const hook = this.poolManager.getExternalLiquidityHook(pool.key.hooks);
      let prices: bigint[];
      let gasCost = 100_000;

      if (hook) {
        if (side === SwapSide.BUY) return null;
        const quote = await hook.quoteExactInput(
          poolId,
          zeroForOne,
          amounts,
          blockNumber,
        );
        if (!quote) return null;
        ({ prices, gasCost } = quote);
      } else {
        const eventPool = await this.poolManager.getEventPool(
          poolId,
          blockNumber,
        );
        const poolState = await eventPool?.getState(blockNumber);
        let outputs: bigint[] | null;
        if (poolState?.isValid) {
          outputs = this._getOutputs(
            pool,
            poolState,
            amounts,
            zeroForOne,
            side,
            eventPool?.hook,
          );
        } else {
          this.logger.warn(
            `${this.dexKey}-${this.network}: pool ${poolId} state was not found...falling back to rpc`,
          );
          outputs = await this.queryPriceFromRpc(
            zeroForOne,
            amounts,
            pool,
            side,
            blockNumber,
          );
        }
        if (!outputs || outputs.every(price => price === 0n || price === 1n))
          return null;
        prices = outputs;
      }

      return {
        unit: BI_POWS[to.decimals],
        prices,
        data: {
          path: [
            {
              pool: {
                id: pool.id,
                key: pool.key,
              },
              tokenIn: zeroForOne ? pool.key.currency0 : pool.key.currency1,
              tokenOut: zeroForOne ? pool.key.currency1 : pool.key.currency0,
              zeroForOne,
            },
          ],
        },
        poolAddresses: [this.poolManagerAddress],
        exchange: this.dexKey,
        gasCost,
        poolIdentifiers: [poolId],
      };
    });

    const prices = await Promise.all(pricesPromises);
    return prices.filter(res => res !== null);
  }

  // Returns estimated gas cost of calldata for this DEX in multiSwap
  getCalldataGasCost(poolPrices: PoolPrices<UniswapV4Data>): number | number[] {
    if (poolPrices.data.path.length === 1) {
      return (
        CALLDATA_GAS_COST.DEX_OVERHEAD +
        // poolKey -> currency0
        CALLDATA_GAS_COST.ADDRESS +
        // poolKey -> currency1
        CALLDATA_GAS_COST.ADDRESS +
        // poolKey -> fee
        CALLDATA_GAS_COST.wordNonZeroBytes(3) +
        // poolKey -> tickSpacing
        CALLDATA_GAS_COST.wordNonZeroBytes(3) +
        //poolKey -> hooks
        CALLDATA_GAS_COST.ADDRESS +
        // zeroForOne
        CALLDATA_GAS_COST.BOOL +
        // amountIn
        CALLDATA_GAS_COST.AMOUNT +
        // amountOutMinimum
        CALLDATA_GAS_COST.AMOUNT +
        // hookData
        CALLDATA_GAS_COST.ZERO_BYTE
      );
    } else {
      return (
        CALLDATA_GAS_COST.DEX_OVERHEAD +
        // currency
        CALLDATA_GAS_COST.ADDRESS +
        // amount
        CALLDATA_GAS_COST.AMOUNT +
        // minAmount
        CALLDATA_GAS_COST.AMOUNT +
        //
        poolPrices.data.path.reduce(step => {
          return (
            CALLDATA_GAS_COST.DEX_OVERHEAD +
            // poolKey -> currency0
            CALLDATA_GAS_COST.ADDRESS +
            // poolKey -> currency1
            CALLDATA_GAS_COST.ADDRESS +
            // poolKey -> fee
            CALLDATA_GAS_COST.wordNonZeroBytes(3) +
            // poolKey -> tickSpacing
            CALLDATA_GAS_COST.wordNonZeroBytes(3) +
            //poolKey -> hooks
            CALLDATA_GAS_COST.ADDRESS +
            // zeroForOne
            CALLDATA_GAS_COST.BOOL +
            // amountIn
            CALLDATA_GAS_COST.AMOUNT +
            // amountOutMinimum
            CALLDATA_GAS_COST.AMOUNT +
            // hookData
            CALLDATA_GAS_COST.ZERO_BYTE
          );
        }, 0)
      );
    }
  }

  getAdapters(side: SwapSide): { name: string; index: number }[] | null {
    return null;
  }

  async getTopPoolsForToken(
    _tokenAddress: Address,
    limit: number,
  ): Promise<PoolLiquidity[]> {
    let tokenAddress = _tokenAddress.toLowerCase();
    if (isETHAddress(tokenAddress)) tokenAddress = NULL_ADDRESS;

    const matchesQueriedToken = (address: Address): boolean =>
      address === tokenAddress ||
      (tokenAddress === NULL_ADDRESS && address === this.wethAddress) ||
      (tokenAddress === this.wethAddress && address === NULL_ADDRESS);

    const externalPools = this.poolManager.externalLiquidityPools.filter(
      pool =>
        matchesQueriedToken(pool.token0.address) ||
        matchesQueriedToken(pool.token1.address),
    );
    const poolIds = UniswapV4PoolsList[this.network]?.map(p => p.id);
    const hooksToQuery = this.supportedHooks
      .filter(hook => !isExternalLiquidityHook(hook))
      .map(hook => hook.address.toLowerCase())
      .concat(NULL_ADDRESS);

    const nativePools = await queryAvailablePoolsForToken(
      this.dexHelper,
      this.logger,
      this.dexKey,
      UniswapV4Config[this.dexKey][this.network].subgraphURL,
      tokenAddress,
      limit,
      poolIds,
      hooksToQuery,
    ).catch(error => {
      if (!externalPools.length) throw error;
      this.logger.warn(
        `Failed to fetch ${this.dexKey} pools for ${tokenAddress}`,
        error,
      );
      return null;
    });

    const pools = [
      ...(nativePools?.pools0 ?? []),
      ...(nativePools?.pools1 ?? []),
    ];
    if (!pools.length && !externalPools.length) return [];
    const blockNumber = await this.dexHelper.provider.getBlockNumber();
    const [nativeStates, backingReserves] = await Promise.all([
      this.poolManager.generateMultiplePoolStates(pools, blockNumber),
      Promise.all(
        externalPools.map(pool =>
          this.poolManager
            .getExternalLiquidityHook(pool.hooks)!
            .getReserves(pool.id, blockNumber),
        ),
      ),
    ]);

    const liquidity: {
      pool: SubgraphConnectorPool;
      amounts: readonly [bigint, bigint];
    }[] = [];
    nativeStates.forEach((state, i) => {
      if (!state) return;
      const { totalAmount0, totalAmount1 } = calculateTotalPoolLiquidity(state);
      liquidity.push({ pool: pools[i], amounts: [totalAmount0, totalAmount1] });
    });
    backingReserves.forEach((amounts, i) => {
      if (amounts) liquidity.push({ pool: externalPools[i], amounts });
    });
    if (!liquidity.length) return [];

    const usdTokenAmounts = await this.dexHelper.getUsdTokenAmounts(
      liquidity.flatMap(({ pool, amounts }) => [
        [
          pool.token0.address === NULL_ADDRESS
            ? ETHER_ADDRESS
            : pool.token0.address,
          amounts[0],
        ],
        [
          pool.token1.address === NULL_ADDRESS
            ? ETHER_ADDRESS
            : pool.token1.address,
          amounts[1],
        ],
      ]),
    );

    return liquidity
      .map(({ pool }, i) => {
        const isToken0 =
          pool.token0.address === tokenAddress ||
          (pool.token1.address !== tokenAddress &&
            matchesQueriedToken(pool.token0.address));
        const connector = isToken0 ? pool.token1 : pool.token0;
        const token0UsdAmount = usdTokenAmounts[i * 2];
        const token1UsdAmount = usdTokenAmounts[i * 2 + 1];

        return {
          exchange: this.dexKey,
          address: pool.id,
          connectorTokens: [
            {
              address: connector.address,
              decimals: Number(connector.decimals),
              liquidityUSD:
                (isToken0 ? token1UsdAmount : token0UsdAmount) *
                UNISWAPV4_EFFICIENCY_FACTOR,
            },
          ],
          liquidityUSD:
            (isToken0 ? token0UsdAmount : token1UsdAmount) *
            UNISWAPV4_EFFICIENCY_FACTOR,
        };
      })
      .sort((a, b) => b.liquidityUSD - a.liquidityUSD)
      .slice(0, limit);
  }

  async queryPriceFromRpc(
    zeroForOne: boolean,
    amounts: bigint[],
    pool: Pool,
    side: SwapSide,
    blockNumber: number,
  ): Promise<bigint[]> {
    const funcName =
      side === SwapSide.SELL
        ? 'quoteExactInputSingle'
        : 'quoteExactOutputSingle';

    const calls = amounts.map(amount => ({
      target: this.quoterAddress,
      callData: this.quoterIface.encodeFunctionData(funcName, [
        {
          poolKey: pool.key,
          zeroForOne,
          exactAmount: amount.toString(),
          hookData: '0x',
        },
      ]),
      decodeFunction: (result: MultiResult<BytesLike> | BytesLike): bigint => {
        // amountOut, gasEstimate
        return generalDecoder(result, ['uint256', 'uint256'], 0n, value =>
          BigInt(value[0].toString()),
        );
      },
    }));

    const results = await this.dexHelper.multiWrapper!.tryAggregate(
      false,
      calls,
      blockNumber,
    );
    return results.map(result => (result.success ? result.returnData : 0n));
  }

  getDexParam(
    srcToken: Address,
    destToken: Address,
    srcAmount: NumberAsString,
    destAmount: NumberAsString,
    recipient: Address,
    data: UniswapV4Data,
    side: SwapSide,
  ): DexExchangeParam {
    let encodingMethod: (
      srcToken: Address,
      destToken: Address,
      data: UniswapV4Data,
      amount1: bigint,
      amount2: bigint,
      recipient: Address,
      weth: Address,
      settleBeforeSwap?: boolean,
    ) => string;

    if (data.path.length === 1 && side === SwapSide.SELL) {
      // Single-hop encoding for SELL side
      encodingMethod = swapExactInputSingleCalldata;
    } else if (data.path.length === 1 && side === SwapSide.BUY) {
      // Single-hop encoding for BUY side
      encodingMethod = swapExactOutputSingleCalldata;
    } else if (data.path.length > 1 && side === SwapSide.SELL) {
      // Multi-hop encoding for SELL side
      encodingMethod = swapExactInputCalldata;
    } else if (data.path.length > 1 && side === SwapSide.BUY) {
      // Multi-hop encoding for BUY side
      encodingMethod = swapExactOutputCalldata;
    } else {
      throw new Error(
        `${this.dexKey}-${this.network}: Logic error for side: ${side}, data.path.length: ${data.path.length}`,
      );
    }

    // Backed hooks take payment from PoolManager during beforeSwap.
    const settleBeforeSwap =
      side === SwapSide.SELL &&
      data.path.some(({ pool }) =>
        this.poolManager.getExternalLiquidityHook(pool.key.hooks),
      );
    const exchangeData = encodingMethod(
      srcToken,
      destToken,
      data,
      BigInt(srcAmount),
      side === SwapSide.SELL ? 0n : BigInt(destAmount),
      recipient,
      this.wethAddress,
      settleBeforeSwap,
    );

    return {
      ...(settleBeforeSwap
        ? { insertFromAmountPos: getPrefundedAmountPosition(exchangeData) }
        : {}),
      needWrapNative: this.needWrapNative,
      sendEthButSupportsInsertFromAmount: true,
      dexFuncHasRecipient: true,
      exchangeData,
      targetExchange: this.routerAddress,
      returnAmountPos: undefined,
      transferSrcTokenBeforeSwap: isETHAddress(srcToken)
        ? undefined
        : this.routerAddress,
      skipApproval: true,
    };
  }

  getAdapterParam(
    srcToken: string,
    destToken: string,
    srcAmount: string,
    destAmount: string,
    data: UniswapV4Data,
    side: SwapSide,
  ): AdapterExchangeParam {
    const payload = '0x';

    return {
      targetExchange: this.routerAddress,
      payload,
      networkFee: '0',
    };
  }
}
