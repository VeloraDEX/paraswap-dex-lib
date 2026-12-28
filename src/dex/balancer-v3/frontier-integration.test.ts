// npx jest src/dex/balancer-v3/frontier-integration.test.ts
/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import {
  checkOnChainPricingNonMulti,
  queryMultiPathPrices,
} from './balancer-test-helpers';
import { DummyDexHelper } from '../../dex-helper/index';
import { Network, SwapSide } from '../../constants';
import { BI_POWS } from '../../bigint-constants';
import { BalancerV3 } from './balancer-v3';
import { checkPoolPrices, checkPoolsLiquidity } from '../../../tests/utils';
import { Tokens } from '../../../tests/constants-e2e';

jest.setTimeout(50 * 1000);

// Aave static aToken wrappers (waEthWETH / waBasWETH) use 27-decimal Ray math
// on-chain vs. the 18-decimal convertToAssets(1e18) rate in @balancer-labs/balancer-maths
// (see balancer-v3-integration.test.ts), causing 1-3 wei rounding differences on buffer hops.
const BOOSTED_BUFFER_MAX_WEI_DIFF = 10n;

async function testPricingOnNetwork(
  frontier: BalancerV3,
  network: Network,
  dexKey: string,
  blockNumber: number,
  srcTokenSymbol: string,
  destTokenSymbol: string,
  side: SwapSide,
  amounts: bigint[],
  maxWeiDiff: bigint = 0n,
) {
  const networkTokens = Tokens[network];

  const pools = await frontier.getPoolIdentifiers(
    networkTokens[srcTokenSymbol],
    networkTokens[destTokenSymbol],
    side,
    blockNumber,
  );
  console.log(
    `${srcTokenSymbol} <> ${destTokenSymbol} Pool Identifiers: `,
    pools,
  );

  expect(pools.length).toBeGreaterThan(0);

  const poolPrices = await frontier.getPricesVolume(
    networkTokens[srcTokenSymbol],
    networkTokens[destTokenSymbol],
    amounts,
    side,
    blockNumber,
    pools,
  );
  console.log(
    `${srcTokenSymbol} <> ${destTokenSymbol} Pool Prices: `,
    poolPrices,
  );

  expect(poolPrices).not.toBeNull();
  checkPoolPrices(poolPrices!, amounts, side, dexKey, false);

  if (maxWeiDiff === 0n) {
    await checkOnChainPricingNonMulti(
      network,
      side,
      frontier,
      blockNumber,
      poolPrices!,
      amounts,
    );
  } else {
    for (const price of poolPrices!) {
      const expectedPrices = await queryMultiPathPrices(
        network,
        side,
        frontier,
        blockNumber,
        price,
        amounts,
      );
      expect(price.prices).toHaveLength(expectedPrices.length);
      for (let i = 0; i < expectedPrices.length; i++) {
        const diff =
          price.prices[i] >= expectedPrices[i]
            ? price.prices[i] - expectedPrices[i]
            : expectedPrices[i] - price.prices[i];
        expect(diff).toBeLessThanOrEqual(maxWeiDiff);
      }
    }
  }
}

describe('Frontier Integration', () => {
  const dexKey = 'Frontier';

  describe('Mainnet', () => {
    const network = Network.MAINNET;
    const dexHelper = new DummyDexHelper(network);
    const tokens = Tokens[network];
    let blockNumber: number;
    let frontier: BalancerV3;

    beforeAll(async () => {
      blockNumber = await dexHelper.web3Provider.eth.getBlockNumber();
      frontier = new BalancerV3(network, dexKey, dexHelper);
      await frontier.initializePricing(blockNumber);
    });

    afterAll(() => {
      frontier?.releaseResources();
    });

    describe('Direct Stable Pool (wstETH <> weETH)', () => {
      const srcTokenSymbol = 'wstETH';
      const destTokenSymbol = 'weETH';
      const amounts = [0n, BI_POWS[16], 2n * BI_POWS[16], 5n * BI_POWS[16]];

      it('getPoolIdentifiers and getPricesVolume SELL (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.SELL,
          amounts,
        );
      });

      it('getPoolIdentifiers and getPricesVolume BUY (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.BUY,
          amounts,
        );
      });
    });

    describe('Direct Gyro E-CLP Pool (waEthWETH <> WBTC)', () => {
      const srcTokenSymbol = 'waEthWETH';
      const destTokenSymbol = 'WBTC';
      const amountsForSell = [
        0n,
        BI_POWS[16],
        2n * BI_POWS[16],
        5n * BI_POWS[16],
      ];
      const amountsForBuy = [0n, 10_000n, 20_000n, 50_000n];

      it('getPoolIdentifiers and getPricesVolume SELL (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.SELL,
          amountsForSell,
        );
      });

      it('getPoolIdentifiers and getPricesVolume BUY (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.BUY,
          amountsForBuy,
        );
      });
    });

    describe('Boosted Gyro E-CLP (WETH <> WBTC)', () => {
      const srcTokenSymbol = 'WETH';
      const destTokenSymbol = 'WBTC';

      const amountsForSell = [
        0n,
        BI_POWS[16],
        2n * BI_POWS[16],
        5n * BI_POWS[16],
        10n * BI_POWS[16],
      ];

      const amountsForBuy = [0n, 10_000n, 20_000n, 50_000n, 100_000n];

      it('getPoolIdentifiers and getPricesVolume SELL', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.SELL,
          amountsForSell,
          BOOSTED_BUFFER_MAX_WEI_DIFF,
        );
      });

      it('getPoolIdentifiers and getPricesVolume BUY', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.BUY,
          amountsForBuy,
          BOOSTED_BUFFER_MAX_WEI_DIFF,
        );
      });

      it('getTopPoolsForToken', async () => {
        const fresh = new BalancerV3(network, dexKey, dexHelper);
        await fresh.updatePoolState();
        const poolLiquidity = await fresh.getTopPoolsForToken(
          tokens[srcTokenSymbol].address,
          10,
        );
        console.log(`${srcTokenSymbol} Top Pools:`, poolLiquidity);
        checkPoolsLiquidity(
          poolLiquidity,
          tokens[srcTokenSymbol].address,
          dexKey,
        );
      });
    });

    describe('Boosted Stable Pool (WETH <> wstETH)', () => {
      const srcTokenSymbol = 'WETH';
      const destTokenSymbol = 'wstETH';

      const amounts = [0n, BI_POWS[16], 2n * BI_POWS[16], 5n * BI_POWS[16]];

      it('getPoolIdentifiers and getPricesVolume SELL', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.SELL,
          amounts,
          BOOSTED_BUFFER_MAX_WEI_DIFF,
        );
      });

      it('getPoolIdentifiers and getPricesVolume BUY', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.BUY,
          amounts,
          BOOSTED_BUFFER_MAX_WEI_DIFF,
        );
      });
    });
  });

  describe('Base', () => {
    const network = Network.BASE;
    const dexHelper = new DummyDexHelper(network);
    const tokens = Tokens[network];
    let blockNumber: number;
    let frontier: BalancerV3;

    beforeAll(async () => {
      blockNumber = await dexHelper.web3Provider.eth.getBlockNumber();
      frontier = new BalancerV3(network, dexKey, dexHelper);
      await frontier.initializePricing(blockNumber);
    });

    afterAll(() => {
      frontier?.releaseResources();
    });

    describe('Direct Stable Pool (cbETH <> wstETH)', () => {
      const srcTokenSymbol = 'cbETH';
      const destTokenSymbol = 'wstETH';
      const amounts = [0n, BI_POWS[16], 5n * BI_POWS[16], 10n * BI_POWS[16]];

      it('getPoolIdentifiers and getPricesVolume SELL (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.SELL,
          amounts,
        );
      });

      it('getPoolIdentifiers and getPricesVolume BUY (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.BUY,
          amounts,
        );
      });
    });

    describe('Boosted Stable Pool (WETH <> wstETH)', () => {
      const srcTokenSymbol = 'WETH';
      const destTokenSymbol = 'wstETH';
      const amounts = [0n, BI_POWS[16], 5n * BI_POWS[16], 10n * BI_POWS[16]];

      it('getPoolIdentifiers and getPricesVolume SELL', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.SELL,
          amounts,
          BOOSTED_BUFFER_MAX_WEI_DIFF,
        );
      });

      it('getPoolIdentifiers and getPricesVolume BUY', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.BUY,
          amounts,
          BOOSTED_BUFFER_MAX_WEI_DIFF,
        );
      });

      it('getTopPoolsForToken', async () => {
        const fresh = new BalancerV3(network, dexKey, dexHelper);
        await fresh.updatePoolState();
        const poolLiquidity = await fresh.getTopPoolsForToken(
          tokens[srcTokenSymbol].address,
          10,
        );
        console.log(`${srcTokenSymbol} Top Pools:`, poolLiquidity);
        checkPoolsLiquidity(
          poolLiquidity,
          tokens[srcTokenSymbol].address,
          dexKey,
        );
      });
    });

    describe('Direct Gyro E-CLP Pool (WETH <> USDC)', () => {
      const srcTokenSymbol = 'WETH';
      const destTokenSymbol = 'USDC';
      const amountsForSell = [0n, BI_POWS[15], 5n * BI_POWS[15], BI_POWS[16]];
      const amountsForBuy = [
        0n,
        1n * BI_POWS[6],
        5n * BI_POWS[6],
        10n * BI_POWS[6],
      ];

      it('getPoolIdentifiers and getPricesVolume SELL (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.SELL,
          amountsForSell,
        );
      });

      it('getPoolIdentifiers and getPricesVolume BUY (exact)', async () => {
        await testPricingOnNetwork(
          frontier,
          network,
          dexKey,
          blockNumber,
          srcTokenSymbol,
          destTokenSymbol,
          SwapSide.BUY,
          amountsForBuy,
        );
      });
    });
  });
});
