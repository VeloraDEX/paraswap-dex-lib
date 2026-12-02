/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { Interface } from '@ethersproject/abi';
import { Network, SwapSide } from '../../constants';
import { DummyDexHelper } from '../../dex-helper';
import { Token } from '../../types';
import RouterABI from './abi/baibai-router-v2.json';
import { BaibaiV2 } from './baibai-v2';
import { vaultInterface } from './baibai-v2-pool';
import { BaibaiV2Config } from './config';

// Compares local PropVault v2.2 curve pricing against live Base mainnet
// BaibaiRouterV2.quoteFor at the same block. Requires HTTP_PROVIDER_8453.
const network = Network.BASE;
const dexKey = 'BaibaiV2';
const routerInterface = new Interface(RouterABI);

const USDC: Token = {
  address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: 6,
  symbol: 'USDC',
};
const WETH: Token = {
  address: '0x4200000000000000000000000000000000000006',
  decimals: 18,
  symbol: 'WETH',
};
const NVDAC: Token = {
  address: '0xb20000000000000000000078ee7ce2fe4908108c',
  decimals: 8,
  symbol: 'NVDAc',
};
const CBBTC: Token = {
  address: '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf',
  decimals: 8,
  symbol: 'cbBTC',
};

const usd = (n: number) => BigInt(n) * 10n ** 6n;

const describeLive = process.env.HTTP_PROVIDER_8453 ? describe : describe.skip;

describeLive('BaibaiV2 integration (Base mainnet)', () => {
  const router = BaibaiV2Config[dexKey][network].router;
  let dexHelper: DummyDexHelper;
  let dex: BaibaiV2;
  let blockNumber: number;
  let executor: string;

  beforeAll(async () => {
    dexHelper = new DummyDexHelper(network);
    dex = new BaibaiV2(network, dexKey, dexHelper);
    blockNumber = await dexHelper.web3Provider.eth.getBlockNumber();
    await dex.initializePricing(blockNumber);
    [executor] = Object.values(dexHelper.config.data.executorsAddresses!);
    console.log(`BaibaiV2 live Base block=${blockNumber} executor=${executor}`);
  });

  afterAll(() => {
    dex?.releaseResources();
  });

  async function quoteOnChain(
    base: Address,
    tokenIn: Address,
    amountIn: bigint,
  ): Promise<bigint> {
    if (amountIn === 0n) return 0n;
    const raw = await dexHelper.web3Provider.eth.call(
      {
        to: router,
        data: routerInterface.encodeFunctionData('quoteFor', [
          base,
          tokenIn,
          amountIn.toString(),
          executor,
        ]),
      },
      blockNumber,
    );
    const { amountOut } = routerInterface.decodeFunctionResult('quoteFor', raw);
    return BigInt(amountOut.toString());
  }

  it('discovers curated Base PropVaults for WETH and NVDAc and handles unregistered cbBTC', async () => {
    const wethPools = await dex.getPoolIdentifiers(
      USDC,
      WETH,
      SwapSide.SELL,
      blockNumber,
    );
    const nvdacPools = await dex.getPoolIdentifiers(
      USDC,
      NVDAC,
      SwapSide.SELL,
      blockNumber,
    );
    const cbbtcPools = await dex.getPoolIdentifiers(
      USDC,
      CBBTC,
      SwapSide.SELL,
      blockNumber,
    );

    expect(wethPools).toContain(
      'baibaiv2_0x96386042b06da6886a0d815c56dc52f5500c3f5c_0x4200000000000000000000000000000000000006',
    );
    expect(nvdacPools).toContain(
      'baibaiv2_0x647d31709e9db2c77d98990dd4f8544ad9d570b3_0xb20000000000000000000078ee7ce2fe4908108c',
    );
    expect(Array.isArray(cbbtcPools)).toBe(true);
  });

  it.each<[string, Token, Token, Token, bigint[], boolean]>([
    [
      'USDC -> WETH',
      USDC,
      WETH,
      WETH,
      [0n, usd(1), usd(100), usd(1_000), usd(5_000), usd(20_000), usd(500_000)],
      true,
    ],
    [
      'WETH -> USDC',
      WETH,
      USDC,
      WETH,
      [
        0n,
        10n ** 15n,
        10n ** 17n,
        10n ** 18n,
        3n * 10n ** 18n,
        10n * 10n ** 18n,
        500n * 10n ** 18n,
      ],
      true,
    ],
    [
      'USDC -> NVDAc',
      USDC,
      NVDAC,
      NVDAC,
      [0n, usd(1), usd(100), usd(1_000), usd(3_000)],
      false,
    ],
    [
      'NVDAc -> USDC',
      NVDAC,
      USDC,
      NVDAC,
      [0n, 10n ** 6n, 10n ** 8n, 5n * 10n ** 8n, 20n * 10n ** 8n],
      false,
    ],
  ])(
    'matches live Base BaibaiRouterV2.quoteFor to 0 wei for %s',
    async (label, src, dest, base, amounts, requireNonZero) => {
      const pools = await dex.getPoolIdentifiers(
        src,
        dest,
        SwapSide.SELL,
        blockNumber,
      );
      expect(pools.length).toBeGreaterThan(0);

      const prices = await dex.getPricesVolume(
        src,
        dest,
        amounts,
        SwapSide.SELL,
        blockNumber,
        pools,
      );
      const local = prices
        ? amounts.map((_, i) =>
            prices.reduce(
              (best, q) => (q.prices[i] > best ? q.prices[i] : best),
              0n,
            ),
          )
        : amounts.map(() => 0n);

      const onChain = await Promise.all(
        amounts.map(amount => quoteOnChain(base.address, src.address, amount)),
      );

      console.log(
        `${label}:`,
        amounts.map((a, i) => `${a}=>${local[i]}/${onChain[i]}`).join(' '),
      );

      if (requireNonZero) {
        expect(onChain.some(x => x > 0n)).toBe(true);
      }
      expect(local).toEqual(onChain);
    },
  );

  it('encodes direct PropVault.swap calldata for the discovered WETH vault', async () => {
    const pools = await dex.getPoolIdentifiers(
      USDC,
      WETH,
      SwapSide.SELL,
      blockNumber,
    );
    const prices = await dex.getPricesVolume(
      USDC,
      WETH,
      [usd(100)],
      SwapSide.SELL,
      blockNumber,
      pools,
    );
    expect(prices).not.toBeNull();
    const quote = prices![0];
    const param = dex.getDexParam(
      USDC.address,
      WETH.address,
      usd(100).toString(),
      quote.prices[0].toString(),
      executor,
      quote.data,
      SwapSide.SELL,
      executor,
    );
    expect(param.targetExchange).toBe(quote.data.vault);
    expect(param.returnAmountPos).toBe(0);
    const decoded = vaultInterface.decodeFunctionData(
      'swap',
      param.exchangeData,
    );
    expect(decoded.base.toLowerCase()).toBe(WETH.address);
    expect(decoded.tokenIn.toLowerCase()).toBe(USDC.address);
    expect(decoded.amountIn.toString()).toBe(usd(100).toString());
  });
});

type Address = string;
