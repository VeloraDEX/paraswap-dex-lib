/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { Interface } from '@ethersproject/abi';
import { hexZeroPad } from 'ethers/lib/utils';
import { checkPoolPrices } from '../../../tests/utils';
import { ETHER_ADDRESS, Network, SwapSide } from '../../constants';
import { DummyDexHelper } from '../../dex-helper/index';
import { Token } from '../../types';
import { getBigIntPow } from '../../utils';
import { DEX_KEY, LIMIT_ORDERS_ADDRESS } from './config';
import { EkuboLimitOrders } from './ekubo-limit-orders';
import { EkuboLimitOrdersBooks } from './ekubo-limit-orders-books';
import { EkuboLimitOrdersData } from './types';

jest.setTimeout(300 * 1000);

// LimitOrdersDataFetcher, which quotes a take by executing and reverting it
const LENS_ADDRESS = '0xBd22604F2714A24646a583AFf3B2Ffc88d15e6d6';
const lens = new Interface([
  'function quote(address token0, address token1, bytes32 params) returns (bytes32 update)',
]);

const ZERO = '0x0000000000000000000000000000000000000000';
const ETH: Token = { address: ETHER_ADDRESS, decimals: 18, symbol: 'ETH' };
const USDC: Token = {
  address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  decimals: 6,
  symbol: 'USDC',
};

// The block before the first take of the Ethereum book of ETH and USDC, with
// one order resting: 0.0015 ETH for sale at level -204355.
const PINNED_BLOCK = 26674532;

// What the router gets for `amount` of the take the adapter built: the output
// the contract reports, or nothing when the take cannot spend all of it and
// the router therefore reverts.
async function contractQuote(
  dexHelper: DummyDexHelper,
  blockNumber: number,
  data: EkuboLimitOrdersData,
  amount: bigint,
): Promise<bigint> {
  if (amount === 0n) return 0n;

  // TakeParameters: the amount above bit 128, consumeAll at bit 49, isToken1
  // at bit 48, then the start and the limit level
  const params =
    (amount << 128n) |
    (1n << 49n) |
    ((data.isToken1 ? 1n : 0n) << 48n) |
    (BigInt.asUintN(24, BigInt(data.startLevel)) << 24n) |
    BigInt.asUintN(24, BigInt(data.limitLevel));

  let update: bigint;
  try {
    update = BigInt(
      await dexHelper.provider.call(
        {
          to: LENS_ADDRESS,
          data: lens.encodeFunctionData('quote', [
            data.token0,
            data.token1,
            hexZeroPad(`0x${params.toString(16)}`, 32),
          ]),
        },
        blockNumber,
      ),
    );
  } catch (e) {
    return 0n;
  }

  const delta0 = BigInt.asIntN(128, update >> 128n);
  const delta1 = BigInt.asIntN(128, update);
  const [specified, calculated] = data.isToken1
    ? [delta1, delta0]
    : [delta0, delta1];

  return specified === amount ? -calculated : 0n;
}

async function checkAgainstContract(
  dex: EkuboLimitOrders,
  dexHelper: DummyDexHelper,
  blockNumber: number,
  srcToken: Token,
  destToken: Token,
  amounts: bigint[],
) {
  const prices = await dex.getPricesVolume(
    srcToken,
    destToken,
    amounts,
    SwapSide.SELL,
    blockNumber,
  );
  console.log(
    `${srcToken.symbol} -> ${destToken.symbol} at ${blockNumber}:`,
    prices,
  );
  if (!prices) return null;

  expect(prices).toHaveLength(1);
  const expected = await Promise.all(
    amounts.map(amount =>
      contractQuote(dexHelper, blockNumber, prices[0].data, amount),
    ),
  );
  expect(prices[0].prices).toEqual(expected);

  return prices[0];
}

describe('EkuboLimitOrders integration, Ethereum', () => {
  const network = Network.MAINNET;
  const dexHelper = new DummyDexHelper(network);
  let dex: EkuboLimitOrders;

  beforeEach(() => {
    dex = new EkuboLimitOrders(network, DEX_KEY, dexHelper);
  });

  describe(`at block ${PINNED_BLOCK}`, () => {
    const POOL = `ekubolimitorders_${ZERO}_${USDC.address.toLowerCase()}`;

    it('finds the book of ETH and USDC', async () => {
      await dex.initializePricing(PINNED_BLOCK);

      expect(
        await dex.getPoolIdentifiers(USDC, ETH, SwapSide.SELL, PINNED_BLOCK),
      ).toEqual([POOL]);
      expect(
        await dex.getPoolIdentifiers(ETH, USDC, SwapSide.SELL, PINNED_BLOCK),
      ).toEqual([]);
    });

    it('quotes USDC for ETH as the contract does', async () => {
      await dex.initializePricing(PINNED_BLOCK);

      // evenly spaced, as the price check expects
      const amounts = [0n, 1n, 2n, 3n, 4n, 5n].map(i => i * 400_000n);
      const prices = await checkAgainstContract(
        dex,
        dexHelper,
        PINNED_BLOCK,
        USDC,
        ETH,
        amounts,
      );

      expect(prices).not.toBeNull();
      checkPoolPrices([prices!], amounts, SwapSide.SELL, DEX_KEY);
      expect(prices!.poolIdentifiers).toEqual([POOL]);
      expect(prices!.poolAddresses).toEqual([LIMIT_ORDERS_ADDRESS]);
    });

    it('quotes the take of the next block, the whole ask and nothing over it', async () => {
      await dex.initializePricing(PINNED_BLOCK);

      const prices = await checkAgainstContract(
        dex,
        dexHelper,
        PINNED_BLOCK,
        USDC,
        ETH,
        // what the next block took, the cost of the whole ask, and more
        [1_538_098n, 2_000_188n, 2_000_189n, 3_000_000n],
      );
      expect(prices!.prices).toEqual([
        1_153_465_089_675_384n,
        1_500_000_000_000_000n,
        0n,
        0n,
      ]);
    });

    it('quotes no ETH for USDC, with no bid, and no exact output', async () => {
      await dex.initializePricing(PINNED_BLOCK);

      expect(
        await dex.getPricesVolume(
          ETH,
          USDC,
          [10n ** 15n],
          SwapSide.SELL,
          PINNED_BLOCK,
        ),
      ).toBeNull();
      expect(
        await dex.getPricesVolume(
          USDC,
          ETH,
          [10n ** 14n],
          SwapSide.BUY,
          PINNED_BLOCK,
        ),
      ).toBeNull();
    });
  });

  describe('at the latest block', () => {
    it('quotes every book as the contract does', async () => {
      const blockNumber = await dexHelper.provider.getBlockNumber();
      await dex.initializePricing(blockNumber);
      await dex.updatePoolState();

      const books = (dex as unknown as { books: EkuboLimitOrdersBooks }).books;
      const state = books.getStaleState()!;
      const decimals = (dex as unknown as { decimals: Record<string, number> })
        .decimals;
      console.log(`${Object.keys(state.books).length} books at ${blockNumber}`);

      for (const book of Object.values(state.books)) {
        const tokens = [book.token0, book.token1].map(address => {
          const token =
            address === ZERO ? ETHER_ADDRESS.toLowerCase() : address;
          return { address: token, decimals: decimals[token], symbol: token };
        });
        if (tokens.some(token => token.decimals === undefined)) continue;

        for (const [src, dest] of [tokens, [...tokens].reverse()]) {
          const unit = getBigIntPow(src.decimals);
          await checkAgainstContract(dex, dexHelper, blockNumber, src, dest, [
            0n,
            unit / 1000n,
            unit / 10n,
            unit,
            10n * unit,
            1000n * unit,
          ]);
        }
      }
    });

    it('lists the books of a token', async () => {
      await dex.updatePoolState();

      const pools = await dex.getTopPoolsForToken(USDC.address, 10);
      console.log('Top pools of USDC:', pools);

      for (const pool of pools) {
        expect(pool.exchange).toEqual(DEX_KEY);
        expect(pool.address).toEqual(LIMIT_ORDERS_ADDRESS);
        expect(pool.connectorTokens).toHaveLength(1);
      }
    });
  });
});
