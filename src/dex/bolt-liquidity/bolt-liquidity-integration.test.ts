/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import _ from 'lodash';
import { BytesLike } from 'ethers';
import { Interface, JsonFragment } from '@ethersproject/abi';
import { DummyDexHelper } from '../../dex-helper/index';
import { MultiCallParams } from '../../lib/multi-wrapper';
import { Network, SwapSide, NO_USD_LIQUIDITY } from '../../constants';
import { BI_POWS } from '../../bigint-constants';
import { BoltLiquidity } from './bolt-liquidity';
import { checkPoolPrices } from '../../../tests/utils';
import { expectPoolReserves } from '../../../tests/utils-pool-reserves';
import { Tokens } from '../../../tests/constants-e2e';
import LiquidityPoolABI from '../../abi/bolt-liquidity/LiquidityPool.json';
import SwapFeesABI from '../../abi/bolt-liquidity/SwapFees.json';

const poolIface = new Interface(LiquidityPoolABI as JsonFragment[]);
const swapFeesIface = new Interface(SwapFeesABI as JsonFragment[]);

// Any account without a fee discount, as the prices assume none
const RECIPIENT = '0x000000000000000000000000000000000000dEaD';

async function checkOnChainPricing(
  boltLiquidity: BoltLiquidity,
  blockNumber: number,
  pool: string,
  quoteToken: string,
  amounts: bigint[],
  prices: bigint[],
) {
  const calls: MultiCallParams<bigint>[] = amounts.slice(1).map(amount => ({
    target: pool,
    callData: poolIface.encodeFunctionData('simulateSwap', [
      quoteToken,
      amount,
      RECIPIENT,
    ]),
    decodeFunction: data =>
      poolIface
        .decodeFunctionResult('simulateSwap', data as BytesLike)
        .baseOut.toBigInt(),
  }));
  const { multiWrapper } = boltLiquidity.dexHelper;
  const results = await multiWrapper.tryAggregate(
    false,
    calls,
    blockNumber,
    multiWrapper.defaultBatchSize,
    false,
  );
  // The pricing returns 0 wherever simulateSwap reverts
  const expectedPrices = [0n].concat(
    results.map(({ success, returnData }) => (success ? returnData : 0n)),
  );
  expect(prices).toEqual(expectedPrices);
}

describe('BoltLiquidity', function () {
  const dexKey = 'BoltLiquidity';
  let blockNumber: number;
  let boltLiquidity: BoltLiquidity;

  describe('Arbitrum', () => {
    const network = Network.ARBITRUM;
    const dexHelper = new DummyDexHelper(network);
    const tokens = Tokens[network];

    // The amounts stay well inside the pools' reserves
    const amountsOf = (step: bigint) =>
      Array.from({ length: 11 }, (_, i) => BigInt(i) * step);
    const usdcAmounts = amountsOf(BI_POWS[6]);
    const usdtAmounts = amountsOf(BI_POWS[6]);
    const wethAmounts = amountsOf(BI_POWS[16]);
    const wbtcAmounts = amountsOf(BI_POWS[3]);

    async function testSell(
      srcSymbol: string,
      destSymbol: string,
      amounts: bigint[],
    ) {
      const pools = await boltLiquidity.getPoolIdentifiers(
        tokens[srcSymbol],
        tokens[destSymbol],
        SwapSide.SELL,
        blockNumber,
      );
      console.log(`${srcSymbol} -> ${destSymbol} pools:`, pools);
      expect(pools.length).toBeGreaterThan(0);

      const poolPrices = await boltLiquidity.getPricesVolume(
        tokens[srcSymbol],
        tokens[destSymbol],
        amounts,
        SwapSide.SELL,
        blockNumber,
        pools,
      );
      console.log(`${srcSymbol} -> ${destSymbol} prices:`, poolPrices);
      expect(poolPrices).not.toBeNull();
      checkPoolPrices(poolPrices!, amounts, SwapSide.SELL, dexKey);

      const quoteToken = dexHelper.config.wrapETH(tokens[srcSymbol].address);
      for (const { data, prices } of poolPrices!) {
        await checkOnChainPricing(
          boltLiquidity,
          blockNumber,
          data.pool,
          quoteToken,
          amounts,
          prices,
        );
      }
    }

    // Each pool's base token and reserve, and the quote tokens it lists that
    // have a fee config in SwapFees, on-chain. Like the dex, it leaves out a
    // pool with none
    async function poolsOnChain(pools: string[]) {
      const { multiWrapper } = boltLiquidity.dexHelper;
      const poolMethods = ['getConfig', 'getQuoteTokens', 'getBaseReserve'];
      const [feeConfigs, ...poolResults] = await multiWrapper.aggregate<any>(
        [
          {
            target: boltLiquidity.config.swapFees,
            callData: swapFeesIface.encodeFunctionData('getAllPoolFeeConfigs'),
            decodeFunction: data =>
              swapFeesIface.decodeFunctionResult(
                'getAllPoolFeeConfigs',
                data as BytesLike,
              )[0],
          },
          ...pools.flatMap(pool =>
            poolMethods.map(method => ({
              target: pool,
              callData: poolIface.encodeFunctionData(method),
              decodeFunction: (data: any) =>
                poolIface.decodeFunctionResult(method, data)[0],
            })),
          ),
        ],
        blockNumber,
      );
      const keys = new Set(
        feeConfigs.map(({ pool, quote }: any) =>
          `${pool}_${quote}`.toLowerCase(),
        ),
      );
      return _.chunk(poolResults, poolMethods.length)
        .map(([config, quoteTokens, baseReserve], i) => ({
          pool: pools[i],
          baseToken: config.baseToken.toLowerCase() as string,
          baseReserve: baseReserve.toBigInt() as bigint,
          quoted: (quoteTokens as string[])
            .map(quote => quote.toLowerCase())
            .filter(quote => keys.has(`${pools[i]}_${quote}`)),
        }))
        .filter(({ quoted }) => quoted.length);
    }

    let blockTimeMs: number;

    beforeAll(async () => {
      blockNumber = await dexHelper.web3Provider.eth.getBlockNumber();
      // Prices expire seconds after they are posted, and the contract checks
      // them against the block's time: quote at that time, not the test's
      const { timestamp } = await dexHelper.web3Provider.eth.getBlock(
        blockNumber,
      );
      blockTimeMs = Number(timestamp) * 1000;
      jest.spyOn(Date, 'now').mockReturnValue(blockTimeMs);
      boltLiquidity = new BoltLiquidity(network, dexKey, dexHelper);
      await boltLiquidity.initializePricing(blockNumber);
    });

    afterAll(() => jest.restoreAllMocks());

    it('USDC -> WETH SELL', async () => {
      await testSell('USDC', 'WETH', usdcAmounts);
    });

    it('WETH -> USDC SELL', async () => {
      await testSell('WETH', 'USDC', wethAmounts);
    });

    it('ETH -> USDC SELL', async () => {
      await testSell('ETH', 'USDC', wethAmounts);
    });

    it('USDT -> WETH SELL', async () => {
      await testSell('USDT', 'WETH', usdtAmounts);
    });

    it('USDT -> USDC SELL', async () => {
      await testSell('USDT', 'USDC', usdtAmounts);
    });

    it('WBTC -> USDC SELL', async () => {
      await testSell('WBTC', 'USDC', wbtcAmounts);
    });

    it('USDC -> WETH past the reserve quotes 0', async () => {
      // Far past the WETH pool's reserve, where simulateSwap reverts
      const amounts = [0n, BI_POWS[6], 10_000_000n * BI_POWS[6]];
      const poolPrices = await boltLiquidity.getPricesVolume(
        tokens.USDC,
        tokens.WETH,
        amounts,
        SwapSide.SELL,
        blockNumber,
      );
      expect(poolPrices).toHaveLength(1);
      const [{ data, prices }] = poolPrices!;
      expect(prices[1]).toBeGreaterThan(0n);
      expect(prices[2]).toEqual(0n);
      await checkOnChainPricing(
        boltLiquidity,
        blockNumber,
        data.pool,
        dexHelper.config.wrapETH(tokens.USDC.address),
        amounts,
        prices,
      );
    });

    it('an expired price is not quoted', async () => {
      const { prices } = boltLiquidity.eventPool.getState(blockNumber)!;
      const lastExpiryMs = Object.values(prices).reduce(
        (last, { expiryTimeMs }) => (expiryTimeMs > last ? expiryTimeMs : last),
        0n,
      );
      jest.spyOn(Date, 'now').mockReturnValue(Number(lastExpiryMs) + 1);
      try {
        const poolPrices = await boltLiquidity.getPricesVolume(
          tokens.USDC,
          tokens.WETH,
          usdcAmounts,
          SwapSide.SELL,
          blockNumber,
        );
        expect(poolPrices).toBeNull();
      } finally {
        jest.spyOn(Date, 'now').mockReturnValue(blockTimeMs);
      }
    });

    it('BUY is not priced', async () => {
      const pools = await boltLiquidity.getPoolIdentifiers(
        tokens.USDC,
        tokens.WETH,
        SwapSide.BUY,
        blockNumber,
      );
      const poolPrices = await boltLiquidity.getPricesVolume(
        tokens.USDC,
        tokens.WETH,
        wethAmounts,
        SwapSide.BUY,
        blockNumber,
      );
      expect(pools).toEqual([]);
      expect(poolPrices).toBeNull();
    });

    it('getTopPoolsForToken', async () => {
      // The pool tracker calls updatePoolState without initializePricing
      const tracker = new BoltLiquidity(network, dexKey, dexHelper);
      await tracker.updatePoolState();
      const poolLiquidity = await tracker.getTopPoolsForToken(
        tokens.USDC.address,
        10,
      );
      console.log('USDC top pools:', JSON.stringify(poolLiquidity, null, 2));

      const usdc = tokens.USDC.address.toLowerCase();
      const connector = (address: string, liquidityUSD: unknown) => ({
        address,
        decimals: expect.any(Number),
        liquidityUSD,
      });
      // The pools that sell USDC, and those that take it for their base token
      const expected = (await poolsOnChain(tracker.config.pools)).flatMap(
        ({ pool, baseToken, quoted }) => {
          if (baseToken === usdc) {
            return {
              exchange: dexKey,
              address: pool,
              connectorTokens: _.sortBy(quoted).map(quote =>
                connector(quote, expect.any(Number)),
              ),
              liquidityUSD: NO_USD_LIQUIDITY,
            };
          }
          if (quoted.includes(usdc)) {
            return {
              exchange: dexKey,
              address: pool,
              connectorTokens: [connector(baseToken, NO_USD_LIQUIDITY)],
              liquidityUSD: expect.any(Number),
            };
          }
          return [];
        },
      );
      expect(poolLiquidity).toHaveLength(expected.length);
      // A pool's connectors have no defined order: compare them sorted by
      // address, as `expected` lists them
      expect(
        poolLiquidity.map(pool => ({
          ...pool,
          connectorTokens: _.sortBy(pool.connectorTokens, 'address'),
        })),
      ).toEqual(expect.arrayContaining(expected));
    });

    it('getPoolReserves', async () => {
      const reserves = boltLiquidity.getPoolReserves();
      expectPoolReserves(reserves, dexKey);

      // Each pool sells its base token, up to its reserve, for each quote
      // token it quotes
      const expected = (await poolsOnChain(boltLiquidity.config.pools)).map(
        ({ pool, baseToken, baseReserve, quoted }) => ({
          dex: dexKey,
          id: pool,
          address: pool,
          reserves: Object.fromEntries(
            quoted.map(quote => [
              `${quote}_${baseToken}`,
              baseReserve.toString(),
            ]),
          ),
        }),
      );
      expect(reserves).toHaveLength(expected.length);
      expect(reserves).toEqual(expect.arrayContaining(expected));
    });
  });
});
