import { Interface, Result } from '@ethersproject/abi';
import { hexDataLength } from '@ethersproject/bytes';
import { NULL_ADDRESS, Network } from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { extractSuccessAndValue } from '../../../../lib/decoders';
import { MultiCallParams } from '../../../../lib/multi-wrapper';
import { Logger } from '../../../../types';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';
import { TickMath } from '../../../uniswap-v3/contract-math/TickMath';
import { HooksPermissions, IExternalLiquidityHook } from '../types';
import {
  AQUASPACE_HOOK,
  AQUASPACE_POOLS,
  AVALANCHE_STATE_VIEW,
} from './config';
import { AquaState, AquaTick, MAX_INPUT, quoteExactInput } from './math';

const hookInterface = new Interface([
  'function venueForPool(bytes32) view returns (address)',
  'function tokenJar() view returns (address)',
  'function pollTokenJar() returns (address)',
]);
const venueInterface = new Interface([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function swapFee() view returns (uint24)',
  'function tickSpacing() view returns (uint24)',
  'function liquidity() view returns (uint128)',
  'function getReserves() view returns (uint128 reserve0, uint128 reserve1)',
  'function getPriceAndNearestTicks() view returns (uint160 price, int24 nearest)',
  'function ticks(int24) view returns (int24 previous, int24 next, uint128 liquidity, uint256, uint256, uint160)',
  'function paused() view returns (bool)',
]);
const tokenInterface = new Interface([
  'function balanceOf(address) view returns (uint256)',
]);
const stateViewInterface = new Interface([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
]);
const PROTOCOL_FEE_MULTIPLIER = 25n;
// Gas measured on Avalanche through the swap runner at block 101766438.
const BASE_GAS = 355_000;
const GAS_PER_CROSS = 105_000;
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

type Snapshot = {
  state: AquaState;
  getTick: (index: number) => Promise<AquaTick>;
};

export class AquaSpaceHook implements IExternalLiquidityHook {
  readonly name = 'AquaSpaceHook';
  readonly address = AQUASPACE_HOOK;
  readonly pools = AQUASPACE_POOLS;
  private readonly snapshots = new Map<
    number,
    Map<string, Promise<Snapshot | null>>
  >();

  constructor(
    private readonly dexHelper: IDexHelper,
    network: Network,
    private readonly logger: Logger,
  ) {
    if (network !== Network.AVALANCHE)
      throw new Error('AquaSpace requires Avalanche');
  }

  // Backing swaps and liquidity changes can happen independently of PoolManager events.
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
    const { reserves, balances } = snapshot.state;
    const reserve0 = reserves[0] < balances[0] ? reserves[0] : balances[0];
    const reserve1 = reserves[1] < balances[1] ? reserves[1] : balances[1];
    return reserve0 > 0n || reserve1 > 0n ? [reserve0, reserve1] : null;
  }

  async quoteExactInput(
    poolId: string,
    zeroForOne: boolean,
    amounts: bigint[],
    blockNumber: number,
  ) {
    if (!amounts.some(amount => amount > 0n && amount <= MAX_INPUT))
      return null;
    const snapshot = await this.getSnapshot(poolId, blockNumber);
    if (!snapshot) return null;
    try {
      const quotes = await Promise.all(
        amounts.map(amount =>
          quoteExactInput(snapshot.state, snapshot.getTick, zeroForOne, amount),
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
        `AquaSpace quote failed for ${poolId} at block ${blockNumber}`,
        error,
      );
      return null;
    }
  }

  private getSnapshot(
    poolId: string,
    blockNumber: number,
  ): Promise<Snapshot | null> {
    const pool = this.pools.find(pool => pool.id === poolId.toLowerCase());
    if (!pool || !Number.isSafeInteger(blockNumber) || blockNumber <= 0)
      return Promise.resolve(null);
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
      block.delete(pool.id);
      this.logger.debug(
        `AquaSpace state unavailable for ${pool.id} at block ${blockNumber}`,
        error,
      );
      return null;
    });
    block.set(pool.id, snapshot);
    return snapshot;
  }

  private async readSnapshot(
    pool: (typeof AQUASPACE_POOLS)[number],
    blockNumber: number,
  ): Promise<Snapshot | null> {
    const multi = this.dexHelper.multiWrapper;
    const [venueResult, slot0] = await multi.aggregate(
      [
        call(hookInterface, this.address, 'venueForPool', [pool.id]),
        call(stateViewInterface, AVALANCHE_STATE_VIEW, 'getSlot0', [pool.id]),
      ],
      blockNumber,
    );
    const venue = venueResult[0].toLowerCase();
    if (venue === NULL_ADDRESS || BigInt(slot0.sqrtPriceX96) === 0n)
      return null;

    const packedProtocolFee = BigInt(slot0.protocolFee);
    const calls = [
      call(venueInterface, venue, 'token0'),
      call(venueInterface, venue, 'token1'),
      call(venueInterface, venue, 'getReserves'),
      call(venueInterface, venue, 'getPriceAndNearestTicks'),
      call(venueInterface, venue, 'liquidity'),
      call(venueInterface, venue, 'swapFee'),
      call(venueInterface, venue, 'tickSpacing'),
      call(tokenInterface, pool.token0.address, 'balanceOf', [venue]),
      call(tokenInterface, pool.token1.address, 'balanceOf', [venue]),
    ];
    const results = await multi.tryAggregate<Result>(
      false,
      [
        ...calls,
        // AquaSpace venues without a pause getter revert or return empty data.
        {
          ...call(venueInterface, venue, 'paused'),
          decodeFunction: result => {
            const [, data] = extractSuccessAndValue(result);
            return hexDataLength(data) === 32
              ? venueInterface.decodeFunctionResult('paused', data)
              : [];
          },
        },
      ],
      blockNumber,
      undefined,
      false,
    );
    const pause = results.pop();
    if (pause?.success && pause.returnData[0] === true) return null;
    if (results.some(result => !result.success)) {
      throw new Error('Failed to read AquaSpace backing state');
    }
    const [
      token0,
      token1,
      reserves,
      priceAndTick,
      liquidity,
      fee,
      spacing,
      balance0,
      balance1,
    ] = results.map(result => result.returnData);
    const price = BigInt(priceAndTick.price);
    const nearest = Number(priceAndTick.nearest);
    const tickSpacing = Number(spacing[0]);
    const swapFee = BigInt(fee[0]);
    if (
      token0[0].toLowerCase() !== pool.token0.address ||
      token1[0].toLowerCase() !== pool.token1.address ||
      price < TickMath.MIN_SQRT_RATIO ||
      price > TickMath.MAX_SQRT_RATIO ||
      nearest < TickMath.MIN_TICK ||
      nearest > TickMath.MAX_TICK ||
      tickSpacing <= 0 ||
      tickSpacing >= 2 ** 23 ||
      swapFee >= ProtocolFeeLibrary.PIPS_DENOMINATOR
    )
      return null;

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
            PROTOCOL_FEE_MULTIPLIER,
          ProtocolFeeLibrary.getOneForZeroFee(packedProtocolFee) *
            PROTOCOL_FEE_MULTIPLIER,
        ];
      }
    }

    const ticks = new Map<number, Promise<AquaTick>>();
    const getTick = (index: number) => {
      const cached = ticks.get(index);
      if (cached) return cached;
      const tick = multi
        .aggregate([call(venueInterface, venue, 'ticks', [index])], blockNumber)
        .then(([tick]) => ({
          previous: Number(tick.previous),
          next: Number(tick.next),
          liquidity: BigInt(tick.liquidity),
        }))
        .catch(error => {
          ticks.delete(index);
          throw error;
        });
      ticks.set(index, tick);
      return tick;
    };
    return {
      state: {
        price,
        nearest,
        liquidity: BigInt(liquidity[0]),
        fee: swapFee,
        tickSpacing,
        reserves: [BigInt(reserves.reserve0), BigInt(reserves.reserve1)],
        balances: [BigInt(balance0[0]), BigInt(balance1[0])],
        protocolFees,
      },
      getTick,
    };
  }
}
