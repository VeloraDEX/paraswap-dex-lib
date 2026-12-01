import { Interface, Result } from '@ethersproject/abi';
import { NULL_ADDRESS, Network } from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { extractSuccessAndValue } from '../../../../lib/decoders';
import { MultiCallParams } from '../../../../lib/multi-wrapper';
import { Logger } from '../../../../types';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';
import { HooksPermissions, IExternalLiquidityHook } from '../types';
import { BSC_STATE_VIEW, PANCAKE_V2_HOOK, PANCAKE_V2_POOLS } from './config';
import {
  PAIR_FEE_DENOMINATOR,
  PIPS,
  PancakeV2State,
  UINT112_MAX,
  quoteExactInput,
  quoteExactOutput,
} from './math';

const hookInterface = new Interface([
  'function poolIdToExternalPair(bytes32) view returns (address)',
  'function feePips() view returns (uint24)',
  'function pairFeeNumerator() view returns (uint16)',
  'function protocolFeeMultiplier() view returns (uint24)',
  'function tokenJar() view returns (address)',
  'function pollTokenJar() returns (address)',
]);
const pairInterface = new Interface([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
]);
const stateViewInterface = new Interface([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
]);

// Conservative estimate for V4 UniversalRouter swap + PancakeV2 pair swap + ERC-6909 fee mint.
const SWAP_GAS_COST = 220_000;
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
  pairFeeNumerator: bigint;
  protocolFeeMultiplier: bigint;
};

export class PancakeV2Hook implements IExternalLiquidityHook {
  readonly name = 'PancakeV2Hook';
  readonly address = PANCAKE_V2_HOOK;
  readonly pools = PANCAKE_V2_POOLS;

  private immutableParams: Promise<ImmutableHookParams> | null = null;
  private readonly snapshots = new Map<
    number,
    Map<string, Promise<PancakeV2State | null>>
  >();

  constructor(
    private readonly dexHelper: IDexHelper,
    network: Network,
    private readonly logger: Logger,
  ) {
    if (network !== Network.BSC) {
      throw new Error('PancakeV2Hook requires BSC');
    }
  }

  // Backing PancakeV2 pair reserves change independently of PoolManager events.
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
    const state = await this.getSnapshot(poolId, blockNumber);
    if (!state) return null;
    const [reserve0, reserve1] = state.reserves;
    return reserve0 > 0n && reserve1 > 0n ? [reserve0, reserve1] : null;
  }

  async quoteExactInput(
    poolId: string,
    zeroForOne: boolean,
    amounts: bigint[],
    blockNumber: number,
  ): Promise<{ prices: bigint[]; gasCost: number } | null> {
    if (!amounts.some(amount => amount > 0n && amount <= UINT112_MAX)) {
      return null;
    }
    const state = await this.getSnapshot(poolId, blockNumber);
    if (!state) return null;

    const quotes = amounts.map(amount =>
      quoteExactInput(state, zeroForOne, amount),
    );
    if (quotes.every(quote => quote === null)) return null;

    return {
      prices: quotes.map(quote => quote ?? 0n),
      gasCost: SWAP_GAS_COST,
    };
  }

  async quoteExactOutput(
    poolId: string,
    zeroForOne: boolean,
    amounts: bigint[],
    blockNumber: number,
  ): Promise<{ prices: bigint[]; gasCost: number } | null> {
    if (!amounts.some(amount => amount > 0n && amount <= UINT112_MAX)) {
      return null;
    }
    const state = await this.getSnapshot(poolId, blockNumber);
    if (!state) return null;

    const quotes = amounts.map(amount =>
      quoteExactOutput(state, zeroForOne, amount),
    );
    if (quotes.every(quote => quote === null)) return null;

    return {
      prices: quotes.map(quote => quote ?? 0n),
      gasCost: SWAP_GAS_COST,
    };
  }

  private getImmutableParams(
    blockNumber: number,
  ): Promise<ImmutableHookParams> {
    if (!this.immutableParams) {
      this.immutableParams = this.dexHelper.multiWrapper
        .aggregate(
          [
            call(hookInterface, this.address, 'feePips'),
            call(hookInterface, this.address, 'pairFeeNumerator'),
            call(hookInterface, this.address, 'protocolFeeMultiplier'),
          ],
          blockNumber,
        )
        .then(([feePips, pairFeeNumerator, protocolFeeMultiplier]) => ({
          feePips: BigInt(feePips[0]),
          pairFeeNumerator: BigInt(pairFeeNumerator[0]),
          protocolFeeMultiplier: BigInt(protocolFeeMultiplier[0]),
        }))
        .catch(error => {
          this.immutableParams = null;
          throw error;
        });
    }
    return this.immutableParams;
  }

  private getSnapshot(
    poolId: string,
    blockNumber: number,
  ): Promise<PancakeV2State | null> {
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
        `PancakeV2Hook state unavailable for ${pool.id} at block ${blockNumber}`,
        error,
      );
      return null;
    });
    block.set(pool.id, snapshot);
    return snapshot;
  }

  private async readSnapshot(
    pool: (typeof PANCAKE_V2_POOLS)[number],
    blockNumber: number,
  ): Promise<PancakeV2State | null> {
    const multi = this.dexHelper.multiWrapper;
    const [[pairResult, slot0], params] = await Promise.all([
      multi.aggregate(
        [
          call(hookInterface, this.address, 'poolIdToExternalPair', [pool.id]),
          call(stateViewInterface, BSC_STATE_VIEW, 'getSlot0', [pool.id]),
        ],
        blockNumber,
      ),
      this.getImmutableParams(blockNumber),
    ]);

    const pair = pairResult[0].toLowerCase();
    if (pair === NULL_ADDRESS || BigInt(slot0.sqrtPriceX96) === 0n) {
      return null;
    }

    if (
      params.pairFeeNumerator <= 0n ||
      params.pairFeeNumerator > PAIR_FEE_DENOMINATOR ||
      params.feePips >= PIPS
    ) {
      return null;
    }

    const [token0, token1, reserves] = await multi.aggregate(
      [
        call(pairInterface, pair, 'token0'),
        call(pairInterface, pair, 'token1'),
        call(pairInterface, pair, 'getReserves'),
      ],
      blockNumber,
    );

    if (
      token0[0].toLowerCase() !== pool.token0.address ||
      token1[0].toLowerCase() !== pool.token1.address
    ) {
      return null;
    }

    const packedProtocolFee = BigInt(slot0.protocolFee);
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
            params.protocolFeeMultiplier,
          ProtocolFeeLibrary.getOneForZeroFee(packedProtocolFee) *
            params.protocolFeeMultiplier,
        ];
      }
    }

    return {
      reserves: [BigInt(reserves.reserve0), BigInt(reserves.reserve1)],
      pairFeeNumerator: params.pairFeeNumerator,
      feePips: params.feePips,
      protocolFees,
    };
  }
}
