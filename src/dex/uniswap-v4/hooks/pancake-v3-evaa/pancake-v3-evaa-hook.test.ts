import { defaultAbiCoder, Interface } from '@ethersproject/abi';
import { hexDataSlice } from '@ethersproject/bytes';
import { id } from 'ethers/lib/utils';
import { getLogger } from 'log4js';
import Web3 from 'web3';
import RouterAbi from '../../../../abi/uniswap-v4/router.abi.json';
import {
  ETHER_ADDRESS,
  Network,
  NULL_ADDRESS,
  SwapSide,
} from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { MultiWrapper } from '../../../../lib/multi-wrapper';
import { FullMath } from '../../../uniswap-v3/contract-math/FullMath';
import { UniswapV4Config } from '../../config';
import { UNISWAPV4_EFFICIENCY_FACTOR } from '../../constants';
import { ProtocolFeeLibrary } from '../../contract-math/ProtocolFeeLibrary';
import { swapExactInputCalldata, swapExactOutputCalldata } from '../../encoder';
import { UniswapV4 } from '../../uniswap-v4';
import {
  BSC_STATE_VIEW,
  PANCAKE_V3_EVAA_HOOK,
  PANCAKE_V3_EVAA_POOLS,
} from './config';
import { MAX_INPUT, quoteExactInput } from './math';
import { PancakeV3EvaaHook } from './pancake-v3-evaa-hook';
import bscPools from './testdata/bsc-pools.json';

const { blockNumber } = bscPools;
const JAR = '0x0000000000000000000000000000000000000001';
const WBNB_ADDRESS = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
const USDT_ADDRESS = '0x55d398326f99059ff775485246999027b3197955';
const EVAA_ADDRESS = '0xaa036928c9c0df07d525b55ea8ee690bb5a628c1';
const router = new Interface(RouterAbi);
const bscConfig = UniswapV4Config.UniswapV4[Network.BSC];
const PIPS = ProtocolFeeLibrary.PIPS_DENOMINATOR;

type RpcCall = { target: string; callData: string };
type PoolFixture = (typeof bscPools.pools)[number];

const signatures = [
  'poolIdToExternalPool(bytes32)',
  'feePips()',
  'protocolFeeMultiplier()',
  'tokenJar()',
  'pollTokenJar()',
  'getSlot0(bytes32)',
  'token0()',
  'token1()',
  'slot0()',
  'liquidity()',
  'fee()',
  'tickSpacing()',
  'tickBitmap(int16)',
  'ticks(int24)',
  'balanceOf(address)',
];
const methodBySelector = new Map(
  signatures.map(signature => [id(signature).slice(0, 10), signature]),
);

function setup(
  fixtures: PoolFixture[] = bscPools.pools,
  options: {
    protocolFee?: number;
    jar?: string;
    polledJar?: string;
    uninitialized?: boolean;
    unmapped?: boolean;
    locked?: boolean;
    swapTokens?: boolean;
    zeroBalances?: boolean;
    invalidFee?: boolean;
    wrongFee?: boolean;
    wrongTickSpacing?: boolean;
    failNextSlot0?: boolean;
  } = {},
) {
  const logger = getLogger('PancakeV3EvaaHook test');
  logger.level = 'off';
  const encode = (types: string[], ...values: unknown[]) =>
    defaultAbiCoder.encode(types, values);
  let failSlot0Once = Boolean(options.failNextSlot0);

  const rpc = jest.fn(({ target, callData }: RpcCall) => {
    const addr = target.toLowerCase();
    const method = methodBySelector.get(callData.slice(0, 10));
    const args = '0x' + callData.slice(10);

    if (addr === PANCAKE_V3_EVAA_HOOK) {
      if (method === 'poolIdToExternalPool(bytes32)') {
        if (options.unmapped) return encode(['address'], NULL_ADDRESS);
        const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
        const match = fixtures.find(f => f.id === poolId.toLowerCase());
        return encode(['address'], match?.externalPool ?? NULL_ADDRESS);
      }
      if (method === 'feePips()') {
        return encode(['uint24'], bscPools.feePips);
      }
      if (method === 'protocolFeeMultiplier()') {
        return encode(['uint24'], bscPools.protocolFeeMultiplier);
      }
      if (method === 'tokenJar()') {
        return encode(['address'], options.jar ?? bscPools.tokenJar);
      }
      if (method === 'pollTokenJar()') {
        return encode(['address'], options.polledJar ?? NULL_ADDRESS);
      }
    }

    if (addr === BSC_STATE_VIEW && method === 'getSlot0(bytes32)') {
      const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
      const match = fixtures.find(f => f.id === poolId.toLowerCase());
      return encode(
        ['uint160', 'int24', 'uint24', 'uint24'],
        options.uninitialized ? 0 : match?.v4SqrtPriceX96 ?? 0,
        0,
        options.protocolFee ?? match?.protocolFee ?? 0,
        0,
      );
    }

    const pool = fixtures.find(f => f.externalPool === addr);
    if (pool) {
      if (method === 'token0()') {
        return encode(
          ['address'],
          options.swapTokens ? pool.token1 : pool.token0,
        );
      }
      if (method === 'token1()') {
        return encode(
          ['address'],
          options.swapTokens ? pool.token0 : pool.token1,
        );
      }
      if (method === 'slot0()') {
        if (failSlot0Once) {
          failSlot0Once = false;
          throw new Error('transient rpc error');
        }
        return encode(
          ['uint160', 'int24', 'uint16', 'uint16', 'uint16', 'uint32', 'bool'],
          pool.sqrtPriceX96,
          pool.tick,
          0,
          1,
          1,
          0,
          options.locked ? false : pool.unlocked,
        );
      }
      if (method === 'liquidity()') {
        return encode(['uint128'], pool.liquidity);
      }
      if (method === 'fee()') {
        if (options.invalidFee) return encode(['uint24'], Number(PIPS));
        if (options.wrongFee) return encode(['uint24'], 500);
        return encode(['uint24'], pool.fee);
      }
      if (method === 'tickSpacing()') {
        return encode(
          ['int24'],
          options.wrongTickSpacing
            ? Number(pool.tickSpacing) + 1
            : pool.tickSpacing,
        );
      }
      if (method === 'tickBitmap(int16)') {
        const [wordPos] = defaultAbiCoder.decode(['int16'], args);
        const bitmap = pool.tickBitmap as Record<string, string>;
        return encode(['uint256'], bitmap[String(Number(wordPos))] ?? '0');
      }
      if (method === 'ticks(int24)') {
        const [tick] = defaultAbiCoder.decode(['int24'], args);
        const ticks = pool.ticks as Record<string, string>;
        const net = ticks[String(Number(tick))] ?? '0';
        return encode(
          [
            'uint128',
            'int128',
            'uint256',
            'uint256',
            'int56',
            'uint160',
            'uint32',
            'bool',
          ],
          0,
          net,
          0,
          0,
          0,
          0,
          0,
          net !== '0',
        );
      }
    }

    if (method === 'balanceOf(address)') {
      const [holder] = defaultAbiCoder.decode(['address'], args);
      const match = fixtures.find(
        f =>
          f.externalPool === holder.toLowerCase() &&
          (f.token0 === addr || f.token1 === addr),
      );
      if (match) {
        const balance = options.zeroBalances
          ? '0'
          : match.token0 === addr
          ? match.balances[0]
          : match.balances[1];
        return encode(['uint256'], balance);
      }
    }

    throw new Error(`Unexpected RPC call: ${addr} ${method ?? callData}`);
  });

  const multiContract = {
    methods: {
      aggregate: (calls: RpcCall[]) => ({
        call: async () => ({
          returnData: calls.map(c => rpc(c)),
        }),
      }),
      tryAggregate: (_requireSuccess: boolean, calls: RpcCall[]) => ({
        call: async () =>
          calls.map(c => {
            try {
              return { success: true, returnData: rpc(c) };
            } catch {
              return { success: false, returnData: '0x' };
            }
          }),
      }),
    },
  };
  const multiWrapper = new MultiWrapper(multiContract as any, logger);
  const dexHelper = {
    config: {
      data: {
        network: Network.BSC,
        wrappedNativeTokenAddress: WBNB_ADDRESS,
        nativeTokenDecimals: 18,
        subgraphProxyUrl: '',
        theGraphKey: '',
      },
      isSlave: false,
    },
    provider: {
      _isProvider: true,
      getBlockNumber: jest.fn(async () => blockNumber),
    },
    cache: {
      get: jest.fn().mockResolvedValue(null),
      setex: jest.fn().mockResolvedValue(undefined),
      ttl: jest.fn().mockResolvedValue(0),
    },
    httpRequest: {
      post: jest.fn().mockResolvedValue({ data: { pools: [] } }),
      querySubgraph: jest
        .fn()
        .mockResolvedValue({ data: { pools0: [], pools1: [] } }),
    },
    multiWrapper,
    getLogger: () => logger,
    getUsdTokenAmounts: jest.fn(async (tokens: [string, bigint][]) =>
      tokens.map(([addr, amt]) =>
        addr.toLowerCase() === USDT_ADDRESS
          ? Number(amt) / 1e18
          : (Number(amt) / 1e18) * 18,
      ),
    ),
    web3Provider: new Web3(),
  } as unknown as IDexHelper;

  const hook = new PancakeV3EvaaHook(dexHelper, Network.BSC, logger);
  return { hook, dexHelper, rpc, logger };
}

describe('PancakeV3EvaaHook', () => {
  it('registers canonical BSC USDT/EVAA pool with static fee 100 and tickSpacing 1', () => {
    expect(PANCAKE_V3_EVAA_POOLS).toHaveLength(1);
    expect(PANCAKE_V3_EVAA_POOLS[0].id).toBe(bscPools.pools[0].id);
    expect(PANCAKE_V3_EVAA_POOLS[0].fee).toBe('100');
    expect(PANCAKE_V3_EVAA_POOLS[0].tickSpacing).toBe('1');
    expect(PANCAKE_V3_EVAA_POOLS[0].hooks).toBe(PANCAKE_V3_EVAA_HOOK);
    expect(bscConfig.supportedHooks).toContain(PancakeV3EvaaHook);
  });

  it('rejects non-BSC networks', () => {
    const { dexHelper, logger } = setup();
    expect(
      () => new PancakeV3EvaaHook(dexHelper, Network.MAINNET, logger),
    ).toThrow('PancakeV3EvaaHook requires BSC');
  });

  it('matches live pinned BSC hook.quote() and V4Quoter outputs to 0 wei across all 11 in-bounds vectors and rejects >MAX_CROSSES', async () => {
    const { hook } = setup();
    const pool = bscPools.pools[0];
    const extremeAmount = '10000000000000000000000'; // 10,000 EVAA crosses > MAX_CROSSES ticks

    for (const zeroForOne of [true, false]) {
      const directionQuotes = pool.quotes.filter(
        q => q.zeroForOne === zeroForOne,
      );
      expect(directionQuotes.length).toBeGreaterThanOrEqual(6);

      const res = await hook.quoteExactInput(
        pool.id,
        zeroForOne,
        directionQuotes.map(q => BigInt(q.amount)),
        blockNumber,
      );
      expect(res).not.toBeNull();
      expect(res!.prices).toEqual(
        directionQuotes.map(q =>
          !zeroForOne && q.amount === extremeAmount ? 0n : BigInt(q.output),
        ),
      );
      // Large trades in both directions cross initialized ticks, increasing gas estimate above BASE_GAS
      expect(res!.gasCost).toBeGreaterThan(260_000);
    }
  });

  it('crosses multiple initialized ticks in both directions with exact 0-wei parity', async () => {
    const pool = bscPools.pools[0];
    const bitmap = pool.tickBitmap as Record<string, string>;
    const ticks = pool.ticks as Record<string, string>;
    const pf = BigInt(pool.protocolFee);
    const mult = BigInt(bscPools.protocolFeeMultiplier);
    const state = {
      sqrtPriceX96: BigInt(pool.sqrtPriceX96),
      tick: BigInt(pool.tick),
      liquidity: BigInt(pool.liquidity),
      fee: BigInt(pool.fee),
      tickSpacing: BigInt(pool.tickSpacing),
      authorFeePips: BigInt(bscPools.feePips),
      balances: [BigInt(pool.balances[0]), BigInt(pool.balances[1])] as const,
      protocolFees: [
        ProtocolFeeLibrary.getZeroForOneFee(pf) * mult,
        ProtocolFeeLibrary.getOneForZeroFee(pf) * mult,
      ] as const,
    };
    const getWord = async (w: number) => BigInt(bitmap[String(w)] ?? '0');
    const getTick = async (t: bigint) => BigInt(ticks[String(t)] ?? '0');

    // 100,000 USDT -> EVAA crosses 2 initialized ticks (-30630, -31316)
    const bigZfo = pool.quotes.find(
      q => q.zeroForOne && q.amount === '100000000000000000000000',
    )!;
    const resZfo = await quoteExactInput(
      state,
      getWord,
      getTick,
      true,
      BigInt(bigZfo.amount),
    );
    expect(resZfo).not.toBeNull();
    expect(resZfo!.crosses).toBeGreaterThanOrEqual(2);
    expect(resZfo!.output).toBe(BigInt(bigZfo.output));

    // 5,000 EVAA -> USDT crosses 2 initialized ticks (-26207, -25735)
    const bigOfz = pool.quotes.find(
      q => !q.zeroForOne && q.amount === '5000000000000000000000',
    )!;
    const resOfz = await quoteExactInput(
      state,
      getWord,
      getTick,
      false,
      BigInt(bigOfz.amount),
    );
    expect(resOfz).not.toBeNull();
    expect(resOfz!.crosses).toBeGreaterThanOrEqual(2);
    expect(resOfz!.output).toBe(BigInt(bigOfz.output));
  });

  it('handles protocol fee toggling, pollTokenJar fallback, and protocolFee >= PIPS rejection', async () => {
    const pool = bscPools.pools[0];
    const amt = BigInt(pool.quotes[1].amount); // 100 USDT

    // Zero protocol fee => higher output than with active protocol fee
    const zeroPf = setup(bscPools.pools, { protocolFee: 0 });
    const zeroRes = await zeroPf.hook.quoteExactInput(
      pool.id,
      true,
      [amt],
      blockNumber,
    );
    expect(zeroRes).not.toBeNull();
    const afterAuthor = zeroRes!.prices[0];

    // Active protocol fee = 40 * 25 = 1000 pips with tokenJar set
    const activeRes = await setup().hook.quoteExactInput(
      pool.id,
      true,
      [amt],
      blockNumber,
    );
    const expectedNet =
      afterAuthor - FullMath.mulDivRoundingUp(afterAuthor, 1000n, PIPS);
    expect(activeRes!.prices[0]).toBe(expectedNet);
    expect(activeRes!.prices[0]).toBe(BigInt(pool.quotes[1].output));

    // tokenJar === NULL_ADDRESS, pollTokenJar() returns non-zero JAR => charges protocol fee
    const polledActive = setup(bscPools.pools, {
      jar: NULL_ADDRESS,
      polledJar: JAR,
    });
    const polledActiveRes = await polledActive.hook.quoteExactInput(
      pool.id,
      true,
      [amt],
      blockNumber,
    );
    expect(polledActiveRes!.prices[0]).toBe(expectedNet);

    // tokenJar === NULL_ADDRESS, pollTokenJar() returns NULL_ADDRESS => skips protocol fee
    const polledZero = setup(bscPools.pools, {
      jar: NULL_ADDRESS,
      polledJar: NULL_ADDRESS,
    });
    const polledZeroRes = await polledZero.hook.quoteExactInput(
      pool.id,
      true,
      [amt],
      blockNumber,
    );
    expect(polledZeroRes!.prices[0]).toBe(afterAuthor);

    // Direct math check: protocolFee >= PIPS returns null
    const rejected = await quoteExactInput(
      {
        sqrtPriceX96: BigInt(pool.sqrtPriceX96),
        tick: BigInt(pool.tick),
        liquidity: BigInt(pool.liquidity),
        fee: BigInt(pool.fee),
        tickSpacing: BigInt(pool.tickSpacing),
        authorFeePips: BigInt(bscPools.feePips),
        balances: [BigInt(pool.balances[0]), BigInt(pool.balances[1])],
        protocolFees: [PIPS, 0n],
      },
      async () => 0n,
      async () => 0n,
      true,
      amt,
    );
    expect(rejected).toBeNull();
  });

  it('rejects invalid pool snapshots and evicts transient RPC failures from cache', async () => {
    const pool = bscPools.pools[0];
    const amt = [BigInt(pool.quotes[0].amount)];

    for (const opts of [
      { uninitialized: true },
      { unmapped: true },
      { locked: true },
      { swapTokens: true },
      { invalidFee: true },
      { wrongFee: true },
      { wrongTickSpacing: true },
    ]) {
      const { hook } = setup(bscPools.pools, opts);
      await expect(
        hook.quoteExactInput(pool.id, true, amt, blockNumber),
      ).resolves.toBeNull();
    }

    // Transient RPC failure on slot0 must not poison the block snapshot cache
    const { hook } = setup(bscPools.pools, { failNextSlot0: true });
    await expect(
      hook.quoteExactInput(pool.id, true, amt, blockNumber),
    ).resolves.toBeNull();
    const retry = await hook.quoteExactInput(pool.id, true, amt, blockNumber);
    expect(retry).not.toBeNull();
    expect(retry!.prices[0]).toBe(BigInt(pool.quotes[0].output));
  });

  it('returns reserves when non-zero and null when both balances are zero', async () => {
    const pool = bscPools.pools[0];
    const { hook } = setup();
    await expect(hook.getReserves(pool.id, blockNumber)).resolves.toEqual([
      BigInt(pool.balances[0]),
      BigInt(pool.balances[1]),
    ]);

    const empty = setup(bscPools.pools, { zeroBalances: true });
    await expect(empty.hook.getReserves(pool.id, blockNumber)).resolves.toBe(
      null,
    );
  });

  it('guards against invalid amounts, negative liquidity delta, and partial fills', async () => {
    const pool = bscPools.pools[0];
    const baseState = {
      sqrtPriceX96: BigInt(pool.sqrtPriceX96),
      tick: BigInt(pool.tick),
      liquidity: BigInt(pool.liquidity),
      fee: BigInt(pool.fee),
      tickSpacing: BigInt(pool.tickSpacing),
      authorFeePips: BigInt(bscPools.feePips),
      balances: [BigInt(pool.balances[0]), BigInt(pool.balances[1])] as const,
      protocolFees: [0n, 0n] as const,
    };

    await expect(
      quoteExactInput(
        baseState,
        async () => 0n,
        async () => 0n,
        true,
        0n,
      ),
    ).resolves.toBeNull();
    await expect(
      quoteExactInput(
        baseState,
        async () => 0n,
        async () => 0n,
        true,
        MAX_INPUT + 1n,
      ),
    ).resolves.toBeNull();

    // Corrupted tick liquidityNet causing negative liquidity must return null
    const wordPos = Math.floor(pool.tick / 256);
    const bitPos = ((pool.tick % 256) + 256) % 256;
    await expect(
      quoteExactInput(
        baseState,
        async w => (w === wordPos ? 1n << BigInt(bitPos) : 0n),
        async () => BigInt(pool.liquidity) + 1n,
        true,
        10n ** 24n,
      ),
    ).resolves.toBeNull();
  });

  it('integrates with UniswapV4 for discovery, SELL pricing, BUY rejection, and prefunded SETTLE-before-SWAP calldata', async () => {
    const { dexHelper } = setup();
    const v4 = new UniswapV4(Network.BSC, 'UniswapV4', dexHelper);
    const pool = bscPools.pools[0];

    const usdt = { address: USDT_ADDRESS, decimals: 18 };
    const evaa = { address: EVAA_ADDRESS, decimals: 18 };

    // Pool identifiers
    const ids = await v4.getPoolIdentifiers(
      usdt,
      evaa,
      SwapSide.SELL,
      blockNumber,
    );
    expect(ids).toContain(pool.id);

    // Top pools for USDT and EVAA
    const topUsdt = await v4.getTopPoolsForToken(USDT_ADDRESS, 10);
    expect(topUsdt.some(p => p.address.toLowerCase() === pool.id)).toBe(true);
    const topEvaa = await v4.getTopPoolsForToken(EVAA_ADDRESS, 10);
    expect(topEvaa.some(p => p.address.toLowerCase() === pool.id)).toBe(true);

    // Unrelated / native BNB query should not fail
    const topBnb = await v4.getTopPoolsForToken(ETHER_ADDRESS, 10);
    expect(topBnb.some(p => p.address.toLowerCase() === pool.id)).toBe(false);

    // SELL pricing matches live quote to 0 wei
    const amt = BigInt(pool.quotes[2].amount); // 1,000 USDT
    const sellPrices = await v4.getPricesVolume(
      usdt,
      evaa,
      [0n, amt],
      SwapSide.SELL,
      blockNumber,
      [pool.id],
    );
    expect(sellPrices).not.toBeNull();
    expect(sellPrices!).toHaveLength(1);
    expect(sellPrices![0].prices).toEqual([0n, BigInt(pool.quotes[2].output)]);
    expect(sellPrices![0].data.path[0].pool.key.hooks).toBe(
      PANCAKE_V3_EVAA_HOOK,
    );
    expect(sellPrices![0].gasCost).toBeGreaterThanOrEqual(260_000);
    expect(v4.getCalldataGasCost(sellPrices![0])).toBeGreaterThan(0);

    // BUY side is unsupported for external-liquidity hooks
    const buyPrices = await v4.getPricesVolume(
      usdt,
      evaa,
      [0n, amt],
      SwapSide.BUY,
      blockNumber,
      [pool.id],
    );
    expect(buyPrices).toEqual([]);

    // Prefunded UniversalRouter calldata puts SETTLE before SWAP_EXACT_IN_SINGLE
    const dexParam = v4.getDexParam(
      USDT_ADDRESS,
      EVAA_ADDRESS,
      amt.toString(),
      '1',
      '0x000000000000000000000000000000000000cafe',
      sellPrices![0].data,
      SwapSide.SELL,
    );
    expect(dexParam.targetExchange.toLowerCase()).toBe(
      bscConfig.router.toLowerCase(),
    );
    const decoded = router.decodeFunctionData(
      'execute(bytes,bytes[])',
      dexParam.exchangeData,
    );
    const [, [v4Input]] = [decoded.commands, decoded.inputs];
    const [actionsHex] = defaultAbiCoder.decode(['bytes', 'bytes[]'], v4Input);
    // Actions.SETTLE = 0x0b, Actions.SWAP_EXACT_IN_SINGLE = 0x06, Actions.TAKE = 0x0e
    expect(actionsHex).toBe('0x0b060e');
    expect(dexParam.insertFromAmountPos).toBeGreaterThan(0);
    const wordAtPos = BigInt(
      hexDataSlice(
        dexParam.exchangeData,
        dexParam.insertFromAmountPos!,
        dexParam.insertFromAmountPos! + 32,
      ),
    );
    expect(wordAtPos).toBe(amt);

    // Multi-hop calldata helper with settleBeforeSwap=true also encodes SETTLE first
    const multiHopCalldata = swapExactInputCalldata(
      USDT_ADDRESS,
      EVAA_ADDRESS,
      sellPrices![0].data,
      amt,
      1n,
      '0x000000000000000000000000000000000000cafe',
      WBNB_ADDRESS,
      true,
    );
    const decodedMulti = router.decodeFunctionData(
      'execute(bytes,bytes[])',
      multiHopCalldata,
    );
    const [multiActionsHex] = defaultAbiCoder.decode(
      ['bytes', 'bytes[]'],
      decodedMulti.inputs[0],
    );
    // Actions.SETTLE = 0x0b, Actions.SWAP_EXACT_IN = 0x07, Actions.TAKE = 0x0e
    expect(multiActionsHex).toBe('0x0b070e');

    // Sanity check exactOutput encoder remains untouched
    const exactOutCalldata = swapExactOutputCalldata(
      USDT_ADDRESS,
      EVAA_ADDRESS,
      sellPrices![0].data,
      1n,
      amt,
      '0x000000000000000000000000000000000000cafe',
      WBNB_ADDRESS,
    );
    expect(exactOutCalldata.startsWith('0x')).toBe(true);
    expect(UNISWAPV4_EFFICIENCY_FACTOR).toBeGreaterThan(0);
  });
});
