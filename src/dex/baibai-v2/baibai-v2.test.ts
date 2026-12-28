import { Interface } from '@ethersproject/abi';
import { ETHER_ADDRESS, Network, SwapSide } from '../../constants';
import { DummyDexHelper } from '../../dex-helper';
import { MultiCallParams, MultiResult } from '../../lib/multi-wrapper';
import RouterABI from './abi/baibai-router-v2.json';
import FactoryABI from './abi/prop-vault-factory.json';
import { BaibaiV2 } from './baibai-v2';
import { vaultInterface } from './baibai-v2-pool';
import { Q96 } from './constants';

jest.mock('../../config', () => {
  const original = process.env.HTTP_PROVIDER_8453;
  process.env.HTTP_PROVIDER_8453 = 'http://127.0.0.1:1';
  try {
    return jest.requireActual('../../config');
  } finally {
    if (original === undefined) delete process.env.HTTP_PROVIDER_8453;
    else process.env.HTTP_PROVIDER_8453 = original;
  }
});

// DummyDexHelper starts a recurring PromiseScheduler timer.
beforeAll(() => jest.useFakeTimers());
afterAll(() => jest.useRealTimers());

const routerInterface = new Interface(RouterABI);
const factoryInterface = new Interface(FactoryABI);
const BASE = {
  address: '0x4200000000000000000000000000000000000006',
  decimals: 3,
};
const QUOTE = {
  address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: 3,
};
const SECOND_BASE = {
  address: '0x0000000000000000000000000000000000000007',
  decimals: 3,
};
const NATIVE = { ...BASE, address: ETHER_ADDRESS };
const ROUTER = '0x0000000000000000000000000000000000000001';
const FACTORY = '0x0000000000000000000000000000000000000002';
const VAULT = '0x0000000000000000000000000000000000000003';
const VAULT2 = '0x0000000000000000000000000000000000000004';
const STORE = '0x0000000000000000000000000000000000000005';
const RECIPIENT = '0x0000000000000000000000000000000000000006';
const ZERO = '0x0000000000000000000000000000000000000000';
const DEX_KEY = 'BaibaiV2';
const BLOCK = 1000;
const ID = `baibaiv2_${VAULT}_${BASE.address}`;

type Options = {
  stamp?: number;
  flags?: number;
  paused?: boolean;
  b20Paused?: boolean;
  refEpoch?: number;
  priorityCap?: number;
  assumedTipWei?: bigint;
  baseBucket?: bigint;
  maxSurcharge?: number;
  feeReadFails?: boolean;
  extraVault?: boolean;
  uncuratedFactoryVault?: boolean;
  preUpgrade?: boolean;
  routedBases?: string[] | null;
  executionLagBlocks?: number;
  pricerVersion?: number;
};

function setup(options: Options = {}) {
  const helper = new DummyDexHelper(Network.BASE);
  const [executor] = Object.values(helper.config.data.executorsAddresses!);
  const read = jest.fn(
    (
      target: string,
      data: string,
      block: number | string | undefined,
    ): string | null => {
      if (target === ROUTER) {
        const call = routerInterface.parseTransaction({ data });
        if (options.preUpgrade && block === BLOCK - 1) return null;
        if (call.name === 'routedBases') {
          if (options.routedBases === null) return null;
          return routerInterface.encodeFunctionResult('routedBases', [
            options.routedBases ?? [BASE.address],
          ]);
        }
        expect(call.name).toBe('vaultsFor');
        const base = call.args.base.toLowerCase();
        expect([BASE.address, SECOND_BASE.address]).toContain(base);
        return routerInterface.encodeFunctionResult('vaultsFor', [
          base === BASE.address
            ? options.extraVault
              ? [VAULT, VAULT2]
              : [VAULT]
            : options.routedBases?.includes(base)
            ? [VAULT]
            : [],
        ]);
      }
      if (target === FACTORY) {
        expect(data).toBe(factoryInterface.encodeFunctionData('vaults'));
        return factoryInterface.encodeFunctionResult('vaults', [
          options.extraVault || options.uncuratedFactoryVault
            ? [VAULT, VAULT2]
            : [VAULT],
        ]);
      }
      expect([VAULT, VAULT2]).toContain(target);
      const call = vaultInterface.parseTransaction({ data });
      switch (call.name) {
        case 'listedBases':
          return vaultInterface.encodeFunctionResult('listedBases', [
            [BASE.address, SECOND_BASE.address],
          ]);
        case 'QUOTE_TOKEN':
          return vaultInterface.encodeFunctionResult('QUOTE_TOKEN', [
            QUOTE.address,
          ]);
        case 'callerSurchargePips':
          expect(call.args.base.toLowerCase()).toBe(BASE.address);
          if (call.args.caller.toLowerCase() === executor.toLowerCase()) {
            return options.feeReadFails
              ? null
              : vaultInterface.encodeFunctionResult(call.name, [
                  options.maxSurcharge ?? 2000,
                ]);
          }
          return vaultInterface.encodeFunctionResult(call.name, [0]);
        case 'getPairState': {
          expect(call.args.base.toLowerCase()).toBe(BASE.address);
          const word =
            (BigInt(options.stamp ?? Number(block)) << 224n) |
            (2200n << 192n) |
            (1200n << 176n) |
            (3584n << 160n) |
            (2048n << 144n) |
            (512n << 128n) |
            (2n << 112n) |
            (7n << 40n) |
            (BigInt(options.flags ?? 0) << 32n);
          const cfg = [
            STORE,
            Q96,
            options.refEpoch ?? 7,
            100_000,
            0,
            1,
            1000,
            250,
            100,
            ZERO,
            0,
            0,
            ZERO,
            0,
            BASE.decimals,
            QUOTE.decimals,
            true,
            options.paused ?? false,
            3,
            5,
            50,
            2,
            options.priorityCap ?? 0,
            0,
            false,
            0,
            ZERO,
            options.pricerVersion ?? 1,
          ];
          return vaultInterface.encodeFunctionResult('getPairState', [
            [
              cfg,
              [
                0,
                0,
                options.baseBucket ?? (target === VAULT ? 10_000 : 700),
                10_000,
                0,
                500,
              ],
              [0, 0, 10_000, 10_000, 0, 500],
              word,
              0,
              25_000,
              25_000,
              options.b20Paused ?? false,
              '0x',
            ],
          ]);
        }
        default:
          throw new Error(`Unexpected call ${call.name}`);
      }
    },
  );
  helper.multiWrapper.aggregate = async <T>(
    calls: MultiCallParams<T>[],
    block?: number | string,
  ) =>
    calls.map(({ target, callData, decodeFunction }) =>
      decodeFunction(read(target, callData, block) ?? '0x'),
    );
  helper.multiWrapper.tryAggregate = async <T>(
    _mandatory: boolean,
    calls: MultiCallParams<T>[],
    block?: number | string,
  ) =>
    calls.map(({ target, callData, decodeFunction }): MultiResult<T> => {
      const reply = read(target, callData, block);
      return reply
        ? { success: true, returnData: decodeFunction(reply) }
        : { success: false, returnData: undefined as T };
    });
  jest
    .spyOn(helper.web3Provider.eth, 'getBlockNumber')
    .mockResolvedValue(BLOCK);
  jest.spyOn(helper.augustusApprovals, 'hasApproval').mockResolvedValue(true);
  const dex = new BaibaiV2(Network.BASE, DEX_KEY, helper, {
    router: ROUTER,
    bases: [BASE.address, SECOND_BASE.address],
    executionLagBlocks: options.executionLagBlocks,
    assumedTipWei: options.assumedTipWei,
  });
  return { dex, helper, executor, read };
}

it('discovers router-curated vaults and batches exact-in SELL samples at one block', async () => {
  const { dex, read } = setup();
  await dex.initializePricing(BLOCK);
  const ids = await dex.getPoolIdentifiers(QUOTE, NATIVE, SwapSide.SELL, BLOCK);
  expect(ids).toEqual([ID]);
  const quotes = await dex.getPricesVolume(
    QUOTE,
    NATIVE,
    [0n, 10n, 100n, 1000n, 100_000n],
    SwapSide.SELL,
    BLOCK,
    ids,
  );
  expect(quotes).toEqual([
    {
      unit: 980n,
      prices: [0n, 8n, 98n, 980n, 0n],
      gasCost: 96_000,
      exchange: DEX_KEY,
      poolIdentifiers: [ID],
      poolAddresses: [VAULT],
      data: { vault: VAULT, base: BASE.address },
    },
  ]);
  const sells = await dex.getPricesVolume(
    NATIVE,
    QUOTE,
    [1000n],
    SwapSide.SELL,
    BLOCK,
  );
  expect(sells?.[0].prices).toEqual([980n]);
  expect(read.mock.calls.every(([, , block]) => block === BLOCK)).toBe(true);
  expect(
    read.mock.calls.filter(
      ([target, data]) =>
        target === VAULT &&
        data.startsWith(vaultInterface.getSighash('getPairState')),
    ),
  ).toHaveLength(1);
});

it('excludes uncurated factory vaults and unregistered pairs of curated vaults', async () => {
  const { dex, read } = setup({ uncuratedFactoryVault: true });
  expect(
    await dex.getPoolIdentifiers(BASE, QUOTE, SwapSide.SELL, BLOCK),
  ).toEqual([ID]);
  expect(
    await dex.getPoolIdentifiers(SECOND_BASE, QUOTE, SwapSide.SELL, BLOCK),
  ).toEqual([]);
  expect(read.mock.calls.map(([target]) => target)).toEqual([
    ROUTER,
    ROUTER,
    VAULT,
  ]);
});

it('keeps vaults for the same pair distinct and honors limitPools', async () => {
  const { dex } = setup({ extraVault: true });
  const ids = await dex.getPoolIdentifiers(BASE, QUOTE, SwapSide.SELL, BLOCK);
  expect(ids).toEqual([ID, `baibaiv2_${VAULT2}_${BASE.address}`]);
  expect(
    await dex.getPricesVolume(QUOTE, BASE, [100n], SwapSide.SELL, BLOCK, [
      ids[1],
    ]),
  ).toEqual([
    expect.objectContaining({
      poolIdentifiers: [ids[1]],
      poolAddresses: [VAULT2],
    }),
  ]);
  expect(
    await dex.getPricesVolume(QUOTE, BASE, [100n], SwapSide.SELL, BLOCK, []),
  ).toBeNull();
});

it('dynamically discovers router-registered bases via routedBases and falls back to config.bases', async () => {
  const { dex } = setup({ routedBases: [BASE.address, SECOND_BASE.address] });
  expect(
    await dex.getPoolIdentifiers(SECOND_BASE, QUOTE, SwapSide.SELL, BLOCK),
  ).toEqual([`baibaiv2_${VAULT}_${SECOND_BASE.address}`]);

  const fallback = setup({ routedBases: null }).dex;
  expect(
    await fallback.getPoolIdentifiers(BASE, QUOTE, SwapSide.SELL, BLOCK),
  ).toEqual([ID]);
});

it('skips discovery before the Entrypoint upgrade and recovers at the next block', async () => {
  const { dex } = setup({ preUpgrade: true });
  expect(
    await dex.getPoolIdentifiers(BASE, QUOTE, SwapSide.SELL, BLOCK - 1),
  ).toEqual([]);
  expect(
    await dex.getPoolIdentifiers(BASE, QUOTE, SwapSide.SELL, BLOCK),
  ).toEqual([ID]);
});

it.each([
  { name: 'expired quote', options: { stamp: BLOCK - 6 } },
  {
    name: 'quote expiring during execution lag',
    options: { stamp: BLOCK - 4, executionLagBlocks: 2 },
  },
  { name: 'paused pair', options: { paused: true } },
  { name: 'paused B20 registry', options: { b20Paused: true } },
  { name: 'stale reference epoch', options: { refEpoch: 8 } },
  { name: 'paused ask', options: { flags: 1 } },
  { name: 'unavailable fee', options: { feeReadFails: true } },
])('produces no route price for $name', async ({ options }) => {
  const { dex } = setup(options);
  expect(
    await dex.getPricesVolume(QUOTE, BASE, [0n, 1000n], SwapSide.SELL, BLOCK),
  ).toBeNull();
});

it('rejects exact-output BUY requests and quotes a live bid when the ask is paused', async () => {
  const { dex } = setup({ flags: 1 });
  expect(
    await dex.getPoolIdentifiers(QUOTE, BASE, SwapSide.BUY, BLOCK),
  ).toEqual([]);
  expect(
    await dex.getPricesVolume(QUOTE, BASE, [100n], SwapSide.BUY, BLOCK),
  ).toBeNull();
  expect(
    await dex.getPricesVolume(BASE, QUOTE, [100n], SwapSide.SELL, BLOCK),
  ).toEqual([expect.objectContaining({ prices: [98n] })]);
});

it('quotes the maximum caller surcharge and assumed priority fee while checking low-fee capacity', async () => {
  const { dex } = setup({
    priorityCap: 2000,
    assumedTipWei: 1_050_000_000n,
    stamp: BLOCK - 3,
    executionLagBlocks: 0,
  });
  const quotes = await dex.getPricesVolume(
    QUOTE,
    BASE,
    [1000n],
    SwapSide.SELL,
    BLOCK,
  );
  expect(quotes?.[0].prices).toEqual([977n]);

  // Default assumedTipWei (0) incurs no priority surcharge below the floor.
  const retail = setup({
    priorityCap: 2000,
    stamp: BLOCK - 3,
    executionLagBlocks: 0,
  }).dex;
  const retailQuotes = await retail.getPricesVolume(
    QUOTE,
    BASE,
    [1000n],
    SwapSide.SELL,
    BLOCK,
  );
  expect(retailQuotes?.[0].prices).toEqual([979n]);

  const limited = setup({ baseBucket: 981n }).dex;
  const clipped = await limited.getPricesVolume(
    QUOTE,
    BASE,
    [100n, 1000n],
    SwapSide.SELL,
    BLOCK,
  );
  expect(clipped?.[0].prices).toEqual([98n, 0n]);
});

it('prices the age cliff at the projected execution block when executionLagBlocks is set', async () => {
  const stamp = BLOCK - 1;
  const { dex, read } = setup({ stamp, executionLagBlocks: 2 });
  const exact = setup({ stamp, executionLagBlocks: 0 }).dex;
  const prices = (source: BaibaiV2) =>
    source.getPricesVolume(QUOTE, BASE, [1000n], SwapSide.SELL, BLOCK);

  expect((await prices(exact))?.[0].prices).toEqual([980n]);
  expect((await prices(dex))?.[0].prices).toEqual([979n]);
  expect(read.mock.calls.every(([, , block]) => block === BLOCK)).toBe(true);
});

it('ranks pools by available directional output liquidity and exposes reverse depth', async () => {
  const { dex } = setup({ extraVault: true });
  const pools = await dex.getTopPoolsForToken(QUOTE.address, 1);
  expect(pools).toEqual([
    {
      exchange: DEX_KEY,
      address: VAULT,
      poolIdentifier: ID,
      liquidityUSD: 1,
      connectorTokens: [{ ...BASE, liquidityUSD: 1 }],
    },
  ]);
});

it('builds direct V6 vault calldata and V5 simpleSwap approval/call targets', async () => {
  const { dex, executor, helper } = setup();
  const data = { vault: VAULT, base: BASE.address };
  const param = dex.getDexParam(
    NATIVE.address,
    QUOTE.address,
    '1000',
    '900',
    RECIPIENT,
    data,
    SwapSide.SELL,
    executor,
  );
  expect(param).toMatchObject({
    targetExchange: VAULT,
    needWrapNative: true,
    dexFuncHasRecipient: true,
    returnAmountPos: 0,
  });
  const args = vaultInterface.decodeFunctionData('swap', param.exchangeData);
  expect(args.base.toLowerCase()).toBe(BASE.address);
  expect(args.tokenIn.toLowerCase()).toBe(BASE.address);
  expect(args.amountIn.toString()).toBe('1000');
  expect(args.minAmountOut.toString()).toBe('1');
  expect(args.to).toBe(RECIPIENT);

  const simple = await dex.getSimpleParam(
    QUOTE.address,
    BASE.address,
    '1000',
    '900',
    data,
    SwapSide.SELL,
  );
  expect(helper.augustusApprovals.hasApproval).toHaveBeenCalledWith(
    helper.config.data.augustusAddress,
    QUOTE.address,
    VAULT,
  );
  expect(simple.callees).toEqual([VAULT]);
  expect(simple.values).toEqual(['0']);
  expect(
    vaultInterface
      .decodeFunctionData('swap', simple.calldata[0])
      .to.toLowerCase(),
  ).toBe(helper.config.data.augustusAddress.toLowerCase());
  expect(dex.getAdapters()).toBeNull();
  expect(() => dex.getAdapterParam()).toThrow(
    'no deployed V5 multiSwap adapter',
  );
});

it('fails closed when a pair uses a non-v1 custom pricer', async () => {
  const { dex } = setup({ pricerVersion: 2 });
  const prices = await dex.getPricesVolume(
    BASE,
    QUOTE,
    [0n, 100n],
    SwapSide.SELL,
    BLOCK,
  );
  expect(prices).toBeNull();
});
