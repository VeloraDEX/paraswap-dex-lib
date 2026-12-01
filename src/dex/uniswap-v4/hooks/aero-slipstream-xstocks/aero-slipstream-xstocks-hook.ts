import { Interface, Result } from '@ethersproject/abi';
import { NULL_ADDRESS, Network } from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { extractSuccessAndValue } from '../../../../lib/decoders';
import { MultiCallParams } from '../../../../lib/multi-wrapper';
import { Logger } from '../../../../types';
import { TickMath } from '../../../uniswap-v3/contract-math/TickMath';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';
import { HooksPermissions, IExternalLiquidityHook } from '../types';
import {
  AERO_SLIPSTREAM_XSTOCKS_HOOK,
  AERO_SLIPSTREAM_XSTOCKS_POOLS,
  BASE_STATE_VIEW,
} from './config';
import { AeroSlipstreamState, MAX_INPUT, quoteExactInput } from './math';

const hookInterface = new Interface([
  'function poolIdToExternalPool(bytes32) view returns (address)',
  'function feePips() view returns (uint24)',
  'function protocolFeeMultiplier() view returns (uint24)',
  'function tokenJar() view returns (address)',
  'function pollTokenJar() returns (address)',
]);
const poolInterface = new Interface([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function fee() view returns (uint24)',
  'function tickSpacing() view returns (int24)',
  'function tickBitmap(int16) view returns (uint256)',
  'function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, int128 stakedLiquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, uint256 rewardGrowthOutsideX128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
]);
const tokenInterface = new Interface([
  'function balanceOf(address) view returns (uint256)',
]);
const stateViewInterface = new Interface([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
]);

// Conservative estimate for V4 UniversalRouter swap + Slipstream CLPool swap + ERC-6909 fee mint.
const BASE_GAS = 260_000;
const GAS_PER_CROSS = 65_000;
const CACHED_BLOCKS = 2;

function call(
  iface: Interface,
  target: string,
  method: string,
  args: unknown[] = [],
): MultiCallParams<Result> {
  return {
    target,
    callData: iface.encodeFunctionData(method, args),
    decodeFunction: result =>
      iface.decodeFunctionResult(method, extractSuccessAndValue(result)[1]),
  };
}

type ImmutableHookParams = {
  feePips: bigint;
  protocolFeeMultiplier: bigint;
};

type Snapshot = {
  state: AeroSlipstreamState;
  getBitmapWord: (wordPos: number) => Promise<bigint>;
  getTickLiquidityNet: (tick: bigint) => Promise<bigint>;
};

export class AeroSlipstreamXStocksHook implements IExternalLiquidityHook {
  readonly name = 'AeroSlipstreamXStocksHook';
  readonly address = AERO_SLIPSTREAM_XSTOCKS_HOOK;
  readonly pools = AERO_SLIPSTREAM_XSTOCKS_POOLS;

  private immutableParams: Promise<ImmutableHookParams> | null = null;
  private readonly snapshots = new Map<
    number,
    Map<string, Promise<Snapshot | null>>
  >();

  constructor(
    private readonly dexHelper: IDexHelper,
    network: Network,
    private readonly logger: Logger,
  ) {
    if (network !== Network.BASE) {
      throw new Error('AeroSlipstreamXStocksHook requires Base');
    }
  }

  // Backing Slipstream pool state changes independently of PoolManager events.
  registerPool(): void {}
  async initialize(): Promise<void> {}

  getHookPermissions(): HooksPermissions {
    return {
      beforeInitialize: true,
      afterInitialize: false,
      beforeAddLiquidity: true,
      afterAddLiquidity: false,
      beforeRemoveLiquidity: false,
      afterRemoveLiquidity: false,
      beforeSwap: true,
      afterSwap: false,
      beforeDonate: false,
      afterDonate: false,
      beforeSwapReturnDelta: true,
      afterSwapReturnDelta: false,
      afterAddLiquidityReturnDelta: false,
      afterRemoveLiquidityReturnDelta: false,
    };
  }

  async getReserves(
    poolId: string,
    blockNumber: number,
  ): Promise<readonly [bigint, bigint] | null> {
    const snapshot = await this.getSnapshot(poolId, blockNumber);
    if (!snapshot) return null;
    const [balance0, balance1] = snapshot.state.balances;
    return balance0 > 0n || balance1 > 0n ? [balance0, balance1] : null;
  }

  async quoteExactInput(
    poolId: string,
    zeroForOne: boolean,
    amounts: bigint[],
    blockNumber: number,
  ) {
    if (!amounts.some(amount => amount > 0n && amount <= MAX_INPUT)) {
      return null;
    }
    const snapshot = await this.getSnapshot(poolId, blockNumber);
    if (!snapshot) return null;
    try {
      const quotes = await Promise.all(
        amounts.map(amount =>
          quoteExactInput(
            snapshot.state,
            snapshot.getBitmapWord,
            snapshot.getTickLiquidityNet,
            zeroForOne,
            amount,
          ),
        ),
      );
      if (quotes.every(quote => quote === null)) return null;
      return {
        prices: quotes.map(quote => quote?.output ?? 0n),
        gasCost: quotes.reduce(
          (max, quote) =>
            Math.max(max, BASE_GAS + (quote?.crosses ?? 0) * GAS_PER_CROSS),
          BASE_GAS,
        ),
      };
    } catch (error) {
      this.logger.debug(
        `AeroSlipstreamXStocks quote failed for ${poolId} at block ${blockNumber}`,
        error,
      );
      return null;
    }
  }

  private getImmutableParams(
    blockNumber: number,
  ): Promise<ImmutableHookParams> {
    if (this.immutableParams) return this.immutableParams;
    const promise = this.dexHelper.multiWrapper
      .aggregate(
        [
          call(hookInterface, this.address, 'feePips'),
          call(hookInterface, this.address, 'protocolFeeMultiplier'),
        ],
        blockNumber,
      )
      .then(([feePips, protocolFeeMultiplier]) => ({
        feePips: BigInt(feePips[0]),
        protocolFeeMultiplier: BigInt(protocolFeeMultiplier[0]),
      }))
      .catch(error => {
        this.immutableParams = null;
        throw error;
      });
    this.immutableParams = promise;
    return promise;
  }

  private getSnapshot(
    poolId: string,
    blockNumber: number,
  ): Promise<Snapshot | null> {
    const pool = this.pools.find(p => p.id === poolId.toLowerCase());
    if (!pool || !Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
      return Promise.resolve(null);
    }
    let block = this.snapshots.get(blockNumber);
    if (!block) {
      block = new Map();
      this.snapshots.set(blockNumber, block);
      if (this.snapshots.size > CACHED_BLOCKS) {
        this.snapshots.delete(this.snapshots.keys().next().value!);
      }
    }
    const cached = block.get(pool.id);
    if (cached) return cached;
    const snapshot = this.readSnapshot(pool, blockNumber).catch(error => {
      block!.delete(pool.id);
      this.logger.debug(
        `AeroSlipstreamXStocks state unavailable for ${pool.id} at block ${blockNumber}`,
        error,
      );
      return null;
    });
    block.set(pool.id, snapshot);
    return snapshot;
  }

  private async readSnapshot(
    pool: (typeof AERO_SLIPSTREAM_XSTOCKS_POOLS)[number],
    blockNumber: number,
  ): Promise<Snapshot | null> {
    const multi = this.dexHelper.multiWrapper;
    const [immutableParams, [externalPoolResult, v4Slot0]] = await Promise.all([
      this.getImmutableParams(blockNumber),
      multi.aggregate(
        [
          call(hookInterface, this.address, 'poolIdToExternalPool', [pool.id]),
          call(stateViewInterface, BASE_STATE_VIEW, 'getSlot0', [pool.id]),
        ],
        blockNumber,
      ),
    ]);
    const externalPool = externalPoolResult[0].toLowerCase();
    if (externalPool === NULL_ADDRESS || BigInt(v4Slot0.sqrtPriceX96) === 0n) {
      return null;
    }

    const [
      token0,
      token1,
      slot0,
      liquidity,
      fee,
      tickSpacing,
      balance0,
      balance1,
    ] = await multi.aggregate(
      [
        call(poolInterface, externalPool, 'token0'),
        call(poolInterface, externalPool, 'token1'),
        call(poolInterface, externalPool, 'slot0'),
        call(poolInterface, externalPool, 'liquidity'),
        call(poolInterface, externalPool, 'fee'),
        call(poolInterface, externalPool, 'tickSpacing'),
        call(tokenInterface, pool.token0.address, 'balanceOf', [externalPool]),
        call(tokenInterface, pool.token1.address, 'balanceOf', [externalPool]),
      ],
      blockNumber,
    );

    const sqrtPriceX96 = BigInt(slot0.sqrtPriceX96);
    const tick = BigInt(slot0.tick);
    const spacing = BigInt(tickSpacing[0]);
    const poolFee = BigInt(fee[0]);

    if (
      !slot0.unlocked ||
      token0[0].toLowerCase() !== pool.token0.address ||
      token1[0].toLowerCase() !== pool.token1.address ||
      sqrtPriceX96 < TickMath.MIN_SQRT_RATIO ||
      sqrtPriceX96 > TickMath.MAX_SQRT_RATIO ||
      tick < TickMath.MIN_TICK ||
      tick > TickMath.MAX_TICK ||
      spacing <= 0n ||
      spacing !== BigInt(pool.tickSpacing) ||
      poolFee >= ProtocolFeeLibrary.PIPS_DENOMINATOR ||
      immutableParams.feePips >= ProtocolFeeLibrary.PIPS_DENOMINATOR
    ) {
      return null;
    }

    const packedProtocolFee = BigInt(v4Slot0.protocolFee);
    let protocolFees: [bigint, bigint] = [0n, 0n];
    if (packedProtocolFee !== 0n) {
      let [[jar]] = await multi.aggregate(
        [call(hookInterface, this.address, 'tokenJar')],
        blockNumber,
      );
      if (jar.toLowerCase() === NULL_ADDRESS) {
        // eth_call discards the write performed by pollTokenJar.
        [[jar]] = await multi.aggregate(
          [call(hookInterface, this.address, 'pollTokenJar')],
          blockNumber,
        );
      }
      if (jar.toLowerCase() !== NULL_ADDRESS) {
        protocolFees = [
          ProtocolFeeLibrary.getZeroForOneFee(packedProtocolFee) *
            immutableParams.protocolFeeMultiplier,
          ProtocolFeeLibrary.getOneForZeroFee(packedProtocolFee) *
            immutableParams.protocolFeeMultiplier,
        ];
      }
    }

    const bitmapWords = new Map<number, Promise<bigint>>();
    const getBitmapWord = (wordPos: number): Promise<bigint> => {
      const cached = bitmapWords.get(wordPos);
      if (cached) return cached;
      const word = multi
        .aggregate(
          [call(poolInterface, externalPool, 'tickBitmap', [wordPos])],
          blockNumber,
        )
        .then(([res]) => BigInt(res[0]))
        .catch(error => {
          bitmapWords.delete(wordPos);
          throw error;
        });
      bitmapWords.set(wordPos, word);
      return word;
    };

    const ticks = new Map<bigint, Promise<bigint>>();
    const getTickLiquidityNet = (tickIndex: bigint): Promise<bigint> => {
      const cached = ticks.get(tickIndex);
      if (cached) return cached;
      const tickNet = multi
        .aggregate(
          [call(poolInterface, externalPool, 'ticks', [Number(tickIndex)])],
          blockNumber,
        )
        .then(([res]) => BigInt(res.liquidityNet))
        .catch(error => {
          ticks.delete(tickIndex);
          throw error;
        });
      ticks.set(tickIndex, tickNet);
      return tickNet;
    };

    return {
      state: {
        sqrtPriceX96,
        tick,
        liquidity: BigInt(liquidity[0]),
        fee: poolFee,
        tickSpacing: spacing,
        authorFeePips: immutableParams.feePips,
        balances: [BigInt(balance0[0]), BigInt(balance1[0])],
        protocolFees,
      },
      getBitmapWord,
      getTickLiquidityNet,
    };
  }
}
