/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { Interface } from '@ethersproject/abi';
import { DummyDexHelper } from '../../dex-helper/index';
import { ETHER_ADDRESS, Network, SwapSide } from '../../constants';
import type { Token } from '../../types';
import { FloorAmm } from './floor-amm';
import { FloorAmmConfig } from './config';
import { checkPoolPrices, checkPoolsLiquidity } from '../../../tests/utils';

jest.setTimeout(600 * 1000);

// The contract's own quote views, read at the same block as the dex's prices.
const quoter = new Interface([
  'function quoteBuy(uint256 launchId, uint256 amountIn, address to) view returns (tuple(uint256 tokensOut, uint256 spent, uint256 refund, uint256 priceAfterX64, bool graduatedNow, bool endedNow, bool budgetHit) r)',
  'function quoteSell(uint256 launchId, uint256 tokensIn, address to) view returns (uint256 quoteOut)',
]);
// Any plain address: the views take a beneficiary for per-wallet terms the dex does not price.
const TO = '0x000000000000000000000000000000000000dEaD';
// A sell is filled on whole 10^-6-token units; `sellFromBalance` returns the rest.
const UNIT = 10n ** 12n;

type Launch = {
  id: bigint;
  token: Token;
  quote: Token;
  /** amounts in: 1..10 x this, in the quote (buy) and in the token (sell) */
  buyStep: bigint;
  sellStep: bigint;
};

const launches: Partial<Record<Network, Launch>> = {
  [Network.BASE]: {
    id: 1n,
    token: {
      address: '0x15ed254948832a516d91a8ede7758dd9f0f69b3c',
      decimals: 18,
    },
    quote: { address: ETHER_ADDRESS, decimals: 18 },
    buyStep: 60_000_000_000_000n,
    sellStep: 10_086_364_000_000_000_000n,
  },
};

/** What the contract fills for each amount, as the dex prices it (a refund over 1 ppm, or a budget hit, is priced 0). */
async function onChain(
  dexHelper: DummyDexHelper,
  floorAmm: string,
  launch: Launch,
  isBuy: boolean,
  amounts: bigint[],
  blockNumber: number,
): Promise<bigint[]> {
  return Promise.all(
    amounts.map(async amount => {
      if (amount === 0n) return 0n;
      try {
        if (isBuy) {
          const out = await dexHelper.provider.call(
            {
              to: floorAmm,
              data: quoter.encodeFunctionData('quoteBuy', [
                launch.id,
                amount,
                TO,
              ]),
            },
            blockNumber,
          );
          const [r] = quoter.decodeFunctionResult('quoteBuy', out);
          const refund = BigInt(r.refund.toString());
          if (r.budgetHit || refund * 1_000_000n > amount) return 0n;
          return BigInt(r.tokensOut.toString());
        }
        const whole = amount - (amount % UNIT);
        if (whole === 0n) return 0n;
        const out = await dexHelper.provider.call(
          {
            to: floorAmm,
            data: quoter.encodeFunctionData('quoteSell', [
              launch.id,
              whole,
              TO,
            ]),
          },
          blockNumber,
        );
        return BigInt(
          quoter.decodeFunctionResult('quoteSell', out)[0].toString(),
        );
      } catch (e) {
        return 0n;
      }
    }),
  );
}

describe('FloorAmm', function () {
  const dexKey = 'FloorAmm';

  Object.entries(launches).forEach(([networkKey, launch]) => {
    const network = Number(networkKey) as Network;
    const { token, quote } = launch!;

    describe(`${network}`, () => {
      const dexHelper = new DummyDexHelper(network);
      let blockNumber: number;
      let dex: FloorAmm;

      beforeAll(async () => {
        blockNumber = await dexHelper.web3Provider.eth.getBlockNumber();
        dex = new FloorAmm(network, dexKey, dexHelper);
        await dex.initializePricing(blockNumber);
      });

      afterAll(() => dex?.releaseResources());

      const cases: [string, Token, Token, bigint, boolean][] = [
        ['quote -> token', quote, token, launch!.buyStep, true],
        ['token -> quote', token, quote, launch!.sellStep, false],
      ];

      cases.forEach(([name, src, dest, step, isBuy]) => {
        it(`getPoolIdentifiers and getPricesVolume SELL, ${name}`, async () => {
          const amounts = Array.from(
            { length: 11 },
            (_, i) => BigInt(i) * step,
          );
          const pools = await dex.getPoolIdentifiers(
            src,
            dest,
            SwapSide.SELL,
            blockNumber,
          );
          expect(pools.length).toBe(1);
          const prices = await dex.getPricesVolume(
            src,
            dest,
            amounts,
            SwapSide.SELL,
            blockNumber,
            pools,
          );
          console.log(`${name} prices:`, prices?.[0].prices);
          expect(prices).not.toBeNull();
          checkPoolPrices(prices!, amounts, SwapSide.SELL, dexKey);
          expect(prices![0].prices).toEqual(
            await onChain(
              dexHelper,
              dex.params.floorAmm,
              launch!,
              isBuy,
              amounts,
              blockNumber,
            ),
          );
        });
      });

      it('getPoolIdentifiers BUY is empty (exact-in only)', async () => {
        expect(
          await dex.getPoolIdentifiers(quote, token, SwapSide.BUY, blockNumber),
        ).toEqual([]);
      });

      it('getTopPoolsForToken', async () => {
        // the pool tracker calls updatePoolState, never initializePricing
        const fresh = new FloorAmm(network, dexKey, dexHelper);
        await fresh.updatePoolState();
        const pools = await fresh.getTopPoolsForToken(token.address, 10);
        console.log(`${token.address} top pools:`, pools);
        checkPoolsLiquidity(pools, token.address, dexKey);
        expect(FloorAmmConfig[dexKey][network].floorAmm).toBe(pools[0].address);
        fresh.releaseResources();
      });
    });
  });
});
