import { defaultAbiCoder, Interface } from '@ethersproject/abi';
import { hexDataSlice } from '@ethersproject/bytes';
import { StaticJsonRpcProvider } from '@ethersproject/providers';
import { id } from 'ethers/lib/utils';
import { getLogger } from 'log4js';
import Web3 from 'web3';
import RouterAbi from '../../../../abi/uniswap-v4/router.abi.json';
import { Network, NULL_ADDRESS, SwapSide } from '../../../../constants';
import { IDexHelper } from '../../../../dex-helper';
import { MultiWrapper } from '../../../../lib/multi-wrapper';
import { UniswapV4Config } from '../../config';
import { UNISWAPV4_EFFICIENCY_FACTOR } from '../../constants';
import { UniswapV4 } from '../../uniswap-v4';
import { ArenaFeeHelper } from '../arena/arena-fee-helper';
import { AquaSpaceHook } from './aquaspace-hook';
import {
  AQUASPACE_HOOK,
  AQUASPACE_POOLS,
  AVALANCHE_STATE_VIEW,
} from './config';
import avalanche from './testdata/avalanche.json';
import avalanchePools from './testdata/avalanche-pools.json';

const { blockNumber } = avalanche.pool;
const pinned = avalanche.extra.hX;
const [primaryPool] = AQUASPACE_POOLS;
const JAR = '0x0000000000000000000000000000000000000001';
const config = UniswapV4Config.UniswapV4[Network.AVALANCHE];
const router = new Interface(RouterAbi);

type RpcCall = { target: string; callData: string };
type Fixture = {
  id: string;
  pool: string;
  tokens: string[];
  state: {
    p: string;
    n: number;
    l: string;
    r: string[];
    b: string[];
    f: number;
    ts: number;
  };
  ticks: Partial<Record<string, { p: number; n: number; l: string }>>;
};

const primary: Fixture = {
  id: avalanche.pool.address,
  pool: pinned.v,
  tokens: avalanche.pool.tokens.map(token => token.address),
  state: { ...pinned.s, f: pinned.f, ts: pinned.ts },
  ticks: pinned.t,
};

const signatures = [
  'venueForPool(bytes32)',
  'getSlot0(bytes32)',
  'tokenJar()',
  'pollTokenJar()',
  'getReserves()',
  'getPriceAndNearestTicks()',
  'liquidity()',
  'swapFee()',
  'tickSpacing()',
  'token0()',
  'token1()',
  'balanceOf(address)',
  'paused()',
  'ticks(int24)',
];
const methodBySelector = new Map(
  signatures.map(signature => [id(signature).slice(0, 10), signature]),
);

function setup(
  fixtures: Fixture[] = [primary],
  options: {
    fee?: number;
    jar?: string;
    polledJar?: string;
    paused?: boolean;
    uninitialized?: boolean;
  } = {},
) {
  const logger = getLogger('AquaSpace test');
  logger.level = 'off';
  const encode = (types: string[], ...values: unknown[]) =>
    defaultAbiCoder.encode(types, values);
  const rpc = jest.fn(({ target, callData }: RpcCall, block: number) => {
    expect(block).toBeGreaterThanOrEqual(blockNumber);
    const method = methodBySelector.get(callData.slice(0, 10));
    const args = '0x' + callData.slice(10);
    if (target === AQUASPACE_HOOK) {
      if (method === 'venueForPool(bytes32)') {
        const [poolId] = defaultAbiCoder.decode(['bytes32'], args);
        return encode(
          ['address'],
          fixtures.find(f => f.id === poolId)?.pool ?? NULL_ADDRESS,
        );
      }
      if (method === 'tokenJar()')
        return encode(['address'], options.jar ?? NULL_ADDRESS);
      if (method === 'pollTokenJar()')
        return encode(['address'], options.polledJar ?? NULL_ADDRESS);
    }
    if (target === AVALANCHE_STATE_VIEW && method === 'getSlot0(bytes32)') {
      return encode(
        ['uint160', 'int24', 'uint24', 'uint24'],
        options.uninitialized ? 0 : avalanche.extra.sqrtPriceX96,
        0,
        options.fee ?? 0,
        0,
      );
    }

    if (method === 'balanceOf(address)') {
      const [venue] = defaultAbiCoder.decode(['address'], args);
      const fixture = fixtures.find(f => f.pool === venue.toLowerCase())!;
      return encode(
        ['uint256'],
        fixture.state.b[fixture.tokens.indexOf(target)],
      );
    }
    const fixture = fixtures.find(f => f.pool === target);
    if (!fixture) throw new Error(`Unexpected call ${method} to ${target}`);
    const { state } = fixture;
    switch (method) {
      case 'getReserves()':
        return encode(['uint128', 'uint128'], ...state.r);
      case 'getPriceAndNearestTicks()':
        return encode(['uint160', 'int24'], state.p, state.n);
      case 'liquidity()':
        return encode(['uint128'], state.l);
      case 'swapFee()':
        return encode(['uint24'], state.f);
      case 'tickSpacing()':
        return encode(['uint24'], state.ts);
      case 'token0()':
        return encode(['address'], fixture.tokens[0]);
      case 'token1()':
        return encode(['address'], fixture.tokens[1]);
      case 'paused()':
        return options.paused === undefined
          ? null
          : encode(['bool'], options.paused);
      case 'ticks(int24)': {
        const [index] = defaultAbiCoder.decode(['int24'], args);
        const tick = fixture.ticks[index];
        if (!tick) throw new Error(`Unexpected tick ${index} at ${target}`);
        return encode(
          ['int24', 'int24', 'uint128', 'uint256', 'uint256', 'uint160'],
          tick.p,
          tick.n,
          tick.l,
          0,
          0,
          0,
        );
      }
      default:
        throw new Error(`Unhandled call ${method} to ${target}`);
    }
  });
  const multicall = {
    methods: {
      aggregate: (calls: RpcCall[]) => ({
        call: async (_: undefined, block: number) => ({
          returnData: calls.map(call => {
            const returnData = rpc(call, block);
            if (returnData === null)
              throw new Error('Multicall subcall reverted');
            return returnData;
          }),
        }),
      }),
      tryAggregate: (mandatory: boolean, calls: RpcCall[]) => ({
        call: async (_: undefined, block: number) =>
          calls.map(call => {
            expect(mandatory).toBe(false);
            const returnData = rpc(call, block);
            return {
              success: returnData !== null,
              returnData: returnData ?? '0x',
            };
          }),
      }),
    },
  };
  const subgraph = jest.fn(
    async (_url: string, { query }: { query: string }) => ({
      data: query.includes('pools0:')
        ? { pools0: [], pools1: [] }
        : { pools: [] },
    }),
  );
  const provider = new StaticJsonRpcProvider();
  jest.spyOn(provider, 'getBlockNumber').mockResolvedValue(blockNumber);
  const usd = jest.fn(async (amounts: [string, bigint][]) =>
    amounts.map(([, amount]) => Number(amount) / 1e6),
  );
  const helper = {
    config: {
      isSlave: false,
      data: {
        network: Network.AVALANCHE,
        wrappedNativeTokenAddress: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
      },
    },
    provider,
    web3Provider: new Web3(),
    cache: {
      getAndCacheLocally: async () => null,
      setexAndCacheLocally: jest.fn(),
    },
    blockManager: { subscribeToLogs: jest.fn() },
    httpRequest: { querySubgraph: subgraph },
    getUsdTokenAmounts: usd,
    getLogger: () => logger,
    multiWrapper: new MultiWrapper(
      multicall as unknown as ConstructorParameters<typeof MultiWrapper>[0],
      logger,
    ),
  } as unknown as IDexHelper;

  return {
    dex: new UniswapV4(Network.AVALANCHE, 'UniswapV4', helper),
    hook: new AquaSpaceHook(helper, Network.AVALANCHE, logger),
    rpc,
    subgraph,
    usd,
  };
}

const [token0, token1] = avalanche.pool.tokens;

afterEach(() => jest.restoreAllMocks());

describe('AquaSpace at Avalanche block 101766438', () => {
  // Recorded against the deployed hook via eth_call at the pinned block.
  // Volatile-token input amounts use the backing spot price to size the USD cases.
  test.each(avalanchePools.rows)(
    'routes $pair and matches three sizes in both directions',
    async fixture => {
      const { dex } = setup([fixture]);
      const tokens = fixture.tokens.map((address, i) => ({
        address,
        decimals: fixture.decimals[i],
      }));
      const key = AQUASPACE_POOLS.find(pool => pool.id === fixture.id);
      expect([key?.token0, key?.token1]).toEqual(
        tokens.map(token => ({ ...token, decimals: String(token.decimals) })),
      );
      for (const zeroForOne of [true, false]) {
        const [from, to] = zeroForOne ? tokens : [...tokens].reverse();
        const quotes = fixture.quotes.filter(
          quote => quote.zeroForOne === zeroForOne,
        );
        expect(
          await dex.getPoolIdentifiers(
            from,
            to,
            SwapSide.SELL,
            avalanchePools.block,
          ),
        ).toEqual([fixture.id]);
        const results = await dex.getPricesVolume(
          from,
          to,
          [0n, ...quotes.map(quote => BigInt(quote.amount))],
          SwapSide.SELL,
          avalanchePools.block,
        );
        expect(results).toHaveLength(1);
        expect(results?.[0].prices).toEqual([
          0n,
          ...quotes.map(quote => BigInt(quote.output)),
        ]);
        expect(results?.[0].data.path[0].zeroForOne).toBe(zeroForOne);
      }
    },
  );

  test.each(avalanche.quotes)(
    'quotes $amount raw units, zeroForOne=$zeroForOne, exactly',
    async ({ zeroForOne, amount, output }) => {
      const { hook } = setup();
      const quote = await hook.quoteExactInput(
        primary.id,
        zeroForOne,
        [0n, BigInt(amount)],
        blockNumber,
      );
      expect(quote?.prices).toEqual([0n, BigInt(output)]);
      expect(quote?.gasCost).toBe(
        BigInt(amount) < 14_000_000_000n
          ? 355_000
          : zeroForOne
          ? 565_000
          : 460_000,
      );
    },
  );

  test.each(avalanche.protocolFeeQuotes)(
    'applies directional protocol fee after author fee, zeroForOne=$zeroForOne',
    async ({ zeroForOne, amount, output }) => {
      const { hook, rpc } = setup([primary], {
        fee: (240 << 12) | 100,
        polledJar: JAR,
      });
      const quote = await hook.quoteExactInput(
        primary.id,
        zeroForOne,
        [BigInt(amount)],
        blockNumber,
      );
      expect(quote?.prices).toEqual([BigInt(output)]);
      expect(
        rpc.mock.calls.some(
          ([call]) => call.callData === id('pollTokenJar()').slice(0, 10),
        ),
      ).toBe(true);
    },
  );

  test.each([NULL_ADDRESS, JAR])(
    'matches jar %s without assuming protocol fees are always collectible',
    async jar => {
      const { hook, rpc } = setup([primary], { fee: (240 << 12) | 100, jar });
      const quote = await hook.quoteExactInput(
        primary.id,
        true,
        [100_000_000n],
        blockNumber,
      );
      expect(quote?.prices).toEqual([
        jar === NULL_ADDRESS ? 99_886_313n : 99_636_597n,
      ]);
      expect(
        rpc.mock.calls.some(
          ([call]) => call.callData === id('pollTokenJar()').slice(0, 10),
        ),
      ).toBe(jar === NULL_ADDRESS);
    },
  );

  it('shares pinned reads across concurrent quotes and fetches fresh state for a new block', async () => {
    const { hook, rpc } = setup();
    const quote = (block: number) =>
      hook.quoteExactInput(primary.id, false, [100_000_000n], block);
    const results = await Promise.all([quote(blockNumber), quote(blockNumber)]);
    expect(results).toEqual([
      { prices: [99_953_680n], gasCost: 355_000 },
      { prices: [99_953_680n], gasCost: 355_000 },
    ]);
    const reads = rpc.mock.calls.length;
    await quote(blockNumber + 1);
    expect(rpc.mock.calls.length).toBe(reads * 2);
    expect(
      rpc.mock.calls.filter(([call]) =>
        call.callData.startsWith(id('ticks(int24)').slice(0, 10)),
      ),
    ).toHaveLength(2);
  });

  it('unlists paused or uninitialized pools', async () => {
    for (const options of [{ paused: true }, { uninitialized: true }]) {
      const { dex } = setup([primary], options);
      expect(
        await dex.getPoolIdentifiers(
          token0,
          token1,
          SwapSide.SELL,
          blockNumber,
        ),
      ).toEqual([]);
      expect(
        await dex.getPricesVolume(
          token0,
          token1,
          [100_000_000n],
          SwapSide.SELL,
          blockNumber,
        ),
      ).toEqual([]);
      expect(await dex.getTopPoolsForToken(token0.address, 10)).toEqual([]);
    }
  });

  it('returns unavailable for exhausted, unreconciled, and oversized inputs', async () => {
    for (const state of [
      { ...primary.state, l: '0', n: -887272 },
      { ...primary.state, b: ['107780050725', primary.state.b[1]] },
      { ...primary.state, r: [primary.state.r[0], '1'] },
    ]) {
      const { hook } = setup([{ ...primary, state }]);
      expect(
        await hook.quoteExactInput(
          primary.id,
          true,
          [100_000_000n],
          blockNumber,
        ),
      ).toBeNull();
    }
    const { hook, rpc } = setup();
    expect(
      await hook.quoteExactInput(
        primary.id,
        true,
        [0n, -1n, 1n << 127n],
        blockNumber,
      ),
    ).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects BUY before any backing state or quoter call', async () => {
    const { dex, rpc } = setup();
    expect(
      await dex.getPoolIdentifiers(token0, token1, SwapSide.BUY, blockNumber),
    ).toEqual([]);
    expect(
      await dex.getPricesVolume(
        token0,
        token1,
        [100_000_000n],
        SwapSide.BUY,
        blockNumber,
        [primary.id],
      ),
    ).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('discovers its SELL pool independently of native liquidity and encodes empty hook data', async () => {
    const { dex, subgraph } = setup();
    const arenaInitialize = jest
      .spyOn(ArenaFeeHelper.prototype, 'generateState')
      .mockResolvedValue({ poolIdToTotalFeePpm: {}, protocolFeePpm: 0 });
    await dex.initializePricing(blockNumber);
    expect(arenaInitialize).toHaveBeenCalledWith(blockNumber);
    expect(subgraph).toHaveBeenCalledWith(
      expect.any(String),
      {
        query: expect.any(String),
        variables: expect.objectContaining({
          hooks: expect.not.arrayContaining([AQUASPACE_HOOK]),
        }),
      },
      expect.anything(),
    );
    expect(
      await dex.getPoolIdentifiers(token0, token1, SwapSide.SELL, blockNumber),
    ).toContain(primary.id);
    expect(
      await dex.getPricesVolume(
        token0,
        token1,
        [100_000_000n],
        SwapSide.SELL,
        blockNumber,
        ['unknown'],
      ),
    ).toEqual([]);
    const [quote] = (await dex.getPricesVolume(
      token0,
      token1,
      [0n, 100_000_000n],
      SwapSide.SELL,
      blockNumber,
      [primary.id],
    ))!;
    expect(quote.prices).toEqual([0n, 99_886_313n]);
    expect(quote.gasCost).toBe(355_000);
    expect(quote.poolAddresses).toEqual([config.poolManager]);
    expect(quote.data.path[0].pool.id).toBe(primary.id);
    expect(primaryPool.id).toBe(primary.id);

    const param = dex.getDexParam(
      token0.address,
      token1.address,
      '100000000',
      '99886313',
      JAR,
      quote.data,
      SwapSide.SELL,
    );
    expect(param.targetExchange).toBe(config.router);
    expect(param.transferSrcTokenBeforeSwap).toBe(config.router);
    const { commands, inputs } = router.parseTransaction({
      data: param.exchangeData,
    }).args;
    expect(commands).toBe('0x10');
    const [actions, params] = defaultAbiCoder.decode(
      ['bytes', 'bytes[]'],
      inputs[0],
    );
    expect(actions).toBe('0x0b060e');
    const [settleToken, settleAmount, payerIsUser] = defaultAbiCoder.decode(
      ['address', 'uint256', 'bool'],
      params[0],
    );
    expect(settleToken.toLowerCase()).toBe(token0.address);
    expect(settleAmount.toString()).toBe('100000000');
    expect(payerIsUser).toBe(false);
    const position = param.insertFromAmountPos!;
    expect(
      BigInt(hexDataSlice(param.exchangeData, position, position + 32)),
    ).toBe(100_000_000n);
    const [[key, direction, amount, , hookData]] = defaultAbiCoder.decode(
      [
        'tuple((address,address,uint24,int24,address),bool,uint128,uint128,bytes)',
      ],
      params[1],
    );
    expect(
      key.map((value: string | number) =>
        typeof value === 'string' ? value.toLowerCase() : value,
      ),
    ).toEqual([token0.address, token1.address, 8388608, 1, AQUASPACE_HOOK]);
    expect(direction).toBe(true);
    expect(amount.toString()).toBe('0');
    expect(hookData).toBe('0x');
  });

  it('prefunds merged AquaSpace paths and leaves the native settlement order intact', async () => {
    const second = avalanchePools.rows.find(row => row.pair === 'bUSDT/USDC')!;
    const secondToken = {
      address: second.tokens[0],
      decimals: second.decimals[0],
    };
    const { dex } = setup([primary, second]);
    const quote = async (from: typeof secondToken, to: typeof secondToken) =>
      (await dex.getPricesVolume(
        from,
        to,
        [100_000_000n],
        SwapSide.SELL,
        blockNumber,
      ))![0].data;
    const firstPath = await quote(token0, token1);
    const secondPath = await quote(token1, secondToken);
    const merged = { path: [...firstPath.path, ...secondPath.path] };
    const param = dex.getDexParam(
      token0.address,
      secondToken.address,
      '32',
      '0',
      JAR,
      merged,
      SwapSide.SELL,
    );
    const { inputs } = router.parseTransaction({
      data: param.exchangeData,
    }).args;
    const [actions, params] = defaultAbiCoder.decode(
      ['bytes', 'bytes[]'],
      inputs[0],
    );
    expect(actions).toBe('0x0b070e');
    const [[, path, input]] = defaultAbiCoder.decode(
      ['tuple(address,(address,uint24,int24,address,bytes)[],uint128,uint128)'],
      params[1],
    );
    expect(input.toString()).toBe('0');
    expect(
      path.map((step: [string, number, number, string, string]) => step[4]),
    ).toEqual(['0x', '0x']);
    const position = param.insertFromAmountPos!;
    expect(
      BigInt(hexDataSlice(param.exchangeData, position, position + 32)),
    ).toBe(32n);
    const patched =
      hexDataSlice(param.exchangeData, 0, position) +
      defaultAbiCoder.encode(['uint256'], [123]).slice(2) +
      hexDataSlice(param.exchangeData, position + 32).slice(2);
    const patchedInputs = router.parseTransaction({ data: patched }).args
      .inputs;
    const [, patchedParams] = defaultAbiCoder.decode(
      ['bytes', 'bytes[]'],
      patchedInputs[0],
    );
    const [, updatedAmount] = defaultAbiCoder.decode(
      ['address', 'uint256', 'bool'],
      patchedParams[0],
    );
    expect(updatedAmount.toString()).toBe('123');

    firstPath.path[0].pool.key.hooks = NULL_ADDRESS;
    const native = dex.getDexParam(
      token0.address,
      token1.address,
      '32',
      '0',
      JAR,
      firstPath,
      SwapSide.SELL,
    );
    const nativeInputs = router.parseTransaction({ data: native.exchangeData })
      .args.inputs;
    expect(
      defaultAbiCoder.decode(['bytes', 'bytes[]'], nativeInputs[0])[0],
    ).toBe('0x060b0e');
    expect(native.insertFromAmountPos).toBeUndefined();
  });

  it('ranks the backed pool by reserves even when the subgraph is unavailable', async () => {
    const { dex, subgraph, usd } = setup();
    subgraph.mockRejectedValueOnce(new Error('Subgraph unavailable'));
    expect(await dex.getTopPoolsForToken(token0.address, 1)).toEqual([
      {
        address: primary.id,
        exchange: 'UniswapV4',
        liquidityUSD: 107780.050724 * UNISWAPV4_EFFICIENCY_FACTOR,
        connectorTokens: [
          {
            address: token1.address,
            decimals: token1.decimals,
            liquidityUSD: 14537.090182 * UNISWAPV4_EFFICIENCY_FACTOR,
          },
        ],
      },
    ]);
    expect(usd).toHaveBeenCalledWith([
      [token0.address, 107_780_050_724n],
      [token1.address, 14_537_090_182n],
    ]);
  });
});
