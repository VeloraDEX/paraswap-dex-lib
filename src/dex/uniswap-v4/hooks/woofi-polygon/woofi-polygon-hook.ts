import { Interface, Result } from '@ethersproject/abi';
import { NULL_ADDRESS, Network } from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import {
  booleanDecode,
  extractSuccessAndValue,
  uint256ToBigInt,
} from '../../../../lib/decoders';
import { MultiCallParams } from '../../../../lib/multi-wrapper';
import { Address, Logger } from '../../../../types';
import {
  decimalInfoDecoder,
  stateDecoder,
  tokenInfoDecoder,
} from '../../../woo-fi-v2/decoders';
import { DecimalInfo, TokenInfo, TokenState } from '../../../woo-fi-v2/types';
import { ifaces } from '../../../woo-fi-v2/utils';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';
import { HooksPermissions, IExternalLiquidityHook } from '../types';
import {
  POLYGON_STATE_VIEW,
  WOOFI_POLYGON_HOOK,
  WOOFI_POLYGON_POOLS,
  WOOFI_POLYGON_TOKENS,
} from './config';
import {
  INT128_MAX,
  PIPS,
  WooFiPolygonState,
  getPoolReserves,
  quoteExactInput,
} from './math';

const hookInterface = new Interface([
  'function wooPP() view returns (address)',
  'function feePips() view returns (uint24)',
  'function protocolFeeMultiplier() view returns (uint24)',
  'function tokenJar() view returns (address)',
  'function pollTokenJar() returns (address)',
]);
const wooExtraInterface = new Interface([
  'function quoteToken() view returns (address)',
  'function wooracle() view returns (address)',
  'function balance(address) view returns (uint256)',
]);
const oracleExtraInterface = new Interface([
  'function staleDuration() view returns (uint256)',
]);
const multicallInterface = new Interface([
  'function getCurrentBlockTimestamp() view returns (uint256)',
]);
const stateViewInterface = new Interface([
  'function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
]);

// Conservative estimate for V4 UniversalRouter swap + WooPPV2 sPMM swap (up to base->base) + ERC-6909 fee mint.
const SWAP_GAS_COST = 500_000;
const CACHED_BLOCKS = 2;

function call(
  iface: Interface,
  target: string,
  method: string,
  args: unknown[] = [],
): MultiCallParams<unknown> {
  return {
    target,
    callData: iface.encodeFunctionData(method, args),
    decodeFunction: result =>
      iface.decodeFunctionResult(method, extractSuccessAndValue(result)[1]),
  };
}

type ImmutableHookParams = {
  wooPP: Address;
  quoteToken: Address;
  feePips: bigint;
  protocolFeeMultiplier: bigint;
};

export class WooFiPolygonHook implements IExternalLiquidityHook {
  readonly name = 'WooFiPolygonHook';
  readonly address = WOOFI_POLYGON_HOOK;
  readonly pools = WOOFI_POLYGON_POOLS;

  private immutableParams: Promise<ImmutableHookParams> | null = null;
  private readonly snapshots = new Map<
    number,
    Promise<WooFiPolygonState | null>
  >();

  constructor(
    private readonly dexHelper: IDexHelper,
    network: Network,
    private readonly logger: Logger,
  ) {
    if (network !== Network.POLYGON) {
      throw new Error('WooFiPolygonHook requires Polygon');
    }
  }

  // Backing WooPPV2 reserves and Wooracle prices change independently of PoolManager events.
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
    const pool = this.pools.find(p => p.id === poolId.toLowerCase());
    if (!pool) return null;
    const state = await this.getSnapshot(blockNumber);
    if (!state) return null;
    return getPoolReserves(
      state,
      pool.id,
      pool.token0.address,
      pool.token1.address,
    );
  }

  async quoteExactInput(
    poolId: string,
    zeroForOne: boolean,
    amounts: bigint[],
    blockNumber: number,
  ): Promise<{ prices: bigint[]; gasCost: number } | null> {
    const pool = this.pools.find(p => p.id === poolId.toLowerCase());
    if (!pool) return null;
    if (!amounts.some(amount => amount > 0n && amount <= INT128_MAX)) {
      return null;
    }

    const state = await this.getSnapshot(blockNumber);
    if (!state) return null;

    const quotes = amounts.map(amount =>
      quoteExactInput(
        state,
        pool.id,
        pool.token0.address,
        pool.token1.address,
        zeroForOne,
        amount,
        this.logger,
      ),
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
            call(hookInterface, this.address, 'wooPP'),
            call(hookInterface, this.address, 'feePips'),
            call(hookInterface, this.address, 'protocolFeeMultiplier'),
          ],
          blockNumber,
        )
        .then(async ([wooPPRes, feePipsRes, protocolFeeMultiplierRes]) => {
          const wooPP = ((wooPPRes as Result)[0] as string).toLowerCase();
          if (wooPP === NULL_ADDRESS) {
            throw new Error('WooFiPolygonHook: zero wooPP address');
          }
          const [quoteTokenRes] = await this.dexHelper.multiWrapper.aggregate(
            [call(wooExtraInterface, wooPP, 'quoteToken')],
            blockNumber,
          );
          const quoteToken = (
            (quoteTokenRes as Result)[0] as string
          ).toLowerCase();
          if (quoteToken === NULL_ADDRESS) {
            throw new Error('WooFiPolygonHook: zero quoteToken address');
          }
          return {
            wooPP,
            quoteToken,
            feePips: BigInt((feePipsRes as Result)[0]),
            protocolFeeMultiplier: BigInt(
              (protocolFeeMultiplierRes as Result)[0],
            ),
          };
        })
        .catch(error => {
          this.immutableParams = null;
          throw error;
        });
    }
    return this.immutableParams;
  }

  private getSnapshot(blockNumber: number): Promise<WooFiPolygonState | null> {
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
      return Promise.resolve(null);
    }

    const cached = this.snapshots.get(blockNumber);
    if (cached) return cached;

    if (this.snapshots.size >= CACHED_BLOCKS) {
      this.snapshots.delete(this.snapshots.keys().next().value!);
    }

    const snapshot = this.readSnapshot(blockNumber).catch(error => {
      this.snapshots.delete(blockNumber);
      this.logger.debug(
        `WooFiPolygonHook state unavailable at block ${blockNumber}`,
        error,
      );
      return null;
    });
    this.snapshots.set(blockNumber, snapshot);
    return snapshot;
  }

  private async readSnapshot(
    blockNumber: number,
  ): Promise<WooFiPolygonState | null> {
    const multi = this.dexHelper.multiWrapper;
    const multicallAddress =
      this.dexHelper.multiContract?.options?.address ??
      this.dexHelper.config.data.multicallV2Address;
    if (!multicallAddress || multicallAddress.toLowerCase() === NULL_ADDRESS) {
      return null;
    }
    const params = await this.getImmutableParams(blockNumber);
    if (params.feePips >= PIPS) return null;

    const round1Calls: MultiCallParams<unknown>[] = [
      {
        target: params.wooPP,
        callData: ifaces.PPV2.encodeFunctionData('paused', []),
        decodeFunction: booleanDecode,
      },
      call(wooExtraInterface, params.wooPP, 'wooracle'),
      ...WOOFI_POLYGON_TOKENS.flatMap(token => [
        {
          target: params.wooPP,
          callData: ifaces.PPV2.encodeFunctionData('tokenInfos', [token]),
          decodeFunction: tokenInfoDecoder,
        },
        {
          target: params.wooPP,
          callData: ifaces.PPV2.encodeFunctionData('decimalInfo', [token]),
          decodeFunction: decimalInfoDecoder,
        },
        {
          target: params.wooPP,
          callData: wooExtraInterface.encodeFunctionData('balance', [token]),
          decodeFunction: uint256ToBigInt,
        },
      ]),
      ...this.pools.map(pool =>
        call(stateViewInterface, POLYGON_STATE_VIEW, 'getSlot0', [pool.id]),
      ),
    ];

    const round1 = await multi.aggregate(round1Calls, blockNumber);
    const isPaused = round1[0] as boolean;
    const wooracle = ((round1[1] as Result)[0] as string).toLowerCase();
    if (isPaused || wooracle === NULL_ADDRESS) {
      return null;
    }

    const tokenInfos: Record<Address, TokenInfo> = {};
    const decimals: Record<Address, DecimalInfo> = {};
    const balances: Record<Address, bigint> = {};
    let idx = 2;
    for (const token of WOOFI_POLYGON_TOKENS) {
      tokenInfos[token] = round1[idx] as TokenInfo;
      decimals[token] = round1[idx + 1] as DecimalInfo;
      balances[token] = round1[idx + 2] as bigint;
      idx += 3;
    }

    const initializedPools = new Set<string>();
    const rawProtocolFees: Record<string, bigint> = {};
    let hasNonZeroProtocolFee = false;
    for (const pool of this.pools) {
      const slot0 = round1[idx++] as Result;
      if (BigInt(slot0.sqrtPriceX96) !== 0n) {
        initializedPools.add(pool.id);
        const packedFee = BigInt(slot0.protocolFee);
        rawProtocolFees[pool.id] = packedFee;
        if (packedFee !== 0n) hasNonZeroProtocolFee = true;
      }
    }
    if (initializedPools.size === 0) return null;

    const baseTokens = WOOFI_POLYGON_TOKENS.filter(
      token => token !== params.quoteToken,
    );
    const round2Calls: MultiCallParams<unknown>[] = [
      {
        target: wooracle,
        callData: ifaces.oracleV2.encodeFunctionData('timestamp', []),
        decodeFunction: uint256ToBigInt,
      },
      {
        target: wooracle,
        callData: oracleExtraInterface.encodeFunctionData('staleDuration', []),
        decodeFunction: uint256ToBigInt,
      },
      {
        target: multicallAddress,
        callData: multicallInterface.encodeFunctionData(
          'getCurrentBlockTimestamp',
          [],
        ),
        decodeFunction: uint256ToBigInt,
      },
      ...baseTokens.map(token => ({
        target: wooracle,
        callData: ifaces.oracleV2.encodeFunctionData('state', [token]),
        decodeFunction: stateDecoder,
      })),
    ];
    if (hasNonZeroProtocolFee) {
      round2Calls.push(call(hookInterface, this.address, 'tokenJar'));
    }

    const round2 = await multi.aggregate(round2Calls, blockNumber);
    const oracleTimestamp = round2[0] as bigint;
    const staleDuration = round2[1] as bigint;
    const blockTimestamp = round2[2] as bigint;

    const tokenStates: Record<Address, TokenState> = {};
    for (let i = 0; i < baseTokens.length; i++) {
      tokenStates[baseTokens[i]] = round2[3 + i] as TokenState;
    }

    const protocolFees: Record<string, readonly [bigint, bigint]> = {};
    if (hasNonZeroProtocolFee) {
      let jar = (
        (round2[3 + baseTokens.length] as Result)[0] as string
      ).toLowerCase();
      if (jar === NULL_ADDRESS) {
        // eth_call discards the write performed by pollTokenJar.
        const [polled] = await multi.aggregate(
          [call(hookInterface, this.address, 'pollTokenJar')],
          blockNumber,
        );
        jar = ((polled as Result)[0] as string).toLowerCase();
      }
      if (jar !== NULL_ADDRESS) {
        for (const pool of this.pools) {
          const packed = rawProtocolFees[pool.id] ?? 0n;
          protocolFees[pool.id] = [
            ProtocolFeeLibrary.getZeroForOneFee(packed) *
              params.protocolFeeMultiplier,
            ProtocolFeeLibrary.getOneForZeroFee(packed) *
              params.protocolFeeMultiplier,
          ];
        }
      }
    }

    return {
      quoteToken: params.quoteToken,
      wooState: {
        tokenInfos,
        tokenStates,
        decimals,
        oracleTimestamp,
        isPaused,
      },
      balances,
      feePips: params.feePips,
      protocolFees,
      initializedPools,
      staleDuration,
      blockTimestamp,
    };
  }
}
