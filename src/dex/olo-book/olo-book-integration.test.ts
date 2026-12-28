/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { DummyDexHelper } from '../../dex-helper/index';
import { Network, SwapSide } from '../../constants';
import { BI_POWS } from '../../bigint-constants';
import { OloBook } from './olo-book';
import { checkPoolPrices, checkPoolsLiquidity } from '../../../tests/utils';
import { Tokens } from '../../../tests/constants-e2e';
import { decodePositionWord, oloBookIface, subOrder } from './book-state';
import { PoolPrices } from '../../types';
import { OloBookData } from './types';

// Needs HTTP_PROVIDER_1: an RPC with eth_getLogs over the book's history
// (from its deployment block) and archive eth_call at the test's block.
//
// The book has no on-chain quoter, so the on-chain check reads every order a
// priced version holds from the chain (`orderWord`, `batchOf`) at the block
// priced and requires the state the prices were walked over to equal it.

async function checkOrdersOnChain(
  olo: OloBook,
  blockNumber: number,
  poolPrices: PoolPrices<OloBookData>[],
) {
  const state = olo.eventPool.getState(blockNumber)!;
  const book = olo.params.book;
  const calls: { target: string; callData: string }[] = [];
  const expected: ((ret: string) => void)[] = [];
  for (const { data } of poolPrices) {
    const ver = state.markets[data.marketId].versions[data.version];
    for (const [pos, order] of Object.entries(ver.positions)) {
      calls.push({
        target: book,
        callData: oloBookIface.encodeFunctionData('orderWord', [ver.c, pos]),
      });
      expected.push(ret => {
        const word = BigInt(
          oloBookIface.decodeFunctionResult('orderWord', ret)[0].toString(),
        );
        expect(decodePositionWord(word)).toEqual(order);
      });
    }
    for (const [key, word] of Object.entries(ver.slots)) {
      const [maker, slot] = key.split('_');
      calls.push({
        target: book,
        callData: oloBookIface.encodeFunctionData('batchOf', [
          ver.c,
          maker,
          slot,
        ]),
      });
      expected.push(ret => {
        const chain = BigInt(
          oloBookIface.decodeFunctionResult('batchOf', ret).word.toString(),
        );
        for (let i = 0; i < 4; i++) {
          expect(subOrder(chain, i)).toEqual(subOrder(word, i));
        }
      });
    }
  }
  if (!calls.length) return;
  const { returnData } = await olo.dexHelper.multiContract.methods
    .aggregate(calls)
    .call({}, blockNumber);
  returnData.forEach((ret: string, i: number) => expected[i](ret));
}

async function testPricing(
  olo: OloBook,
  network: Network,
  blockNumber: number,
  src: string,
  dest: string,
  amounts: bigint[],
) {
  const tokens = Tokens[network];
  const pools = await olo.getPoolIdentifiers(
    tokens[src],
    tokens[dest],
    SwapSide.SELL,
    blockNumber,
  );
  console.log(`${src} -> ${dest} pools:`, pools);
  expect(pools.length).toBeGreaterThan(0);

  const poolPrices = await olo.getPricesVolume(
    tokens[src],
    tokens[dest],
    amounts,
    SwapSide.SELL,
    blockNumber,
    pools,
  );
  console.log(`${src} -> ${dest} prices:`, poolPrices);
  expect(poolPrices).not.toBeNull();
  // an amount past the book's depth is priced 0: check the marginal prices up
  // to the first such amount
  for (const p of poolPrices!) {
    const n = p.prices.findIndex((x, i) => i > 0 && x === 0n);
    const upTo = n === -1 ? amounts.length : n;
    checkPoolPrices(
      [{ ...p, prices: p.prices.slice(0, upTo) }],
      amounts.slice(0, upTo),
      SwapSide.SELL,
      olo.dexKey,
    );
  }
  await checkOrdersOnChain(olo, blockNumber, poolPrices!);

  // BUY is not supported in this version
  expect(
    await olo.getPricesVolume(
      tokens[src],
      tokens[dest],
      amounts,
      SwapSide.BUY,
      blockNumber,
    ),
  ).toBeNull();
}

describe('OloBook', function () {
  const dexKey = 'OloBook';

  describe('Mainnet', () => {
    const network = Network.MAINNET;
    const dexHelper = new DummyDexHelper(network);
    const tokens = Tokens[network];
    let blockNumber: number;
    let olo: OloBook;

    const steps = (symbol: string, scale: bigint) =>
      Array.from({ length: 11 }, (_, i) =>
        i === 0 ? 0n : (BigInt(i) * BI_POWS[tokens[symbol].decimals]) / scale,
      );

    beforeAll(async () => {
      blockNumber = await dexHelper.web3Provider.eth.getBlockNumber();
      olo = new OloBook(network, dexKey, dexHelper);
      await olo.initializePricing(blockNumber);
    });

    it('WETH -> USDT', async () => {
      await testPricing(
        olo,
        network,
        blockNumber,
        'WETH',
        'USDT',
        steps('WETH', 100n),
      );
    });

    it('USDT -> WETH', async () => {
      await testPricing(
        olo,
        network,
        blockNumber,
        'USDT',
        'WETH',
        steps('USDT', 1n),
      );
    });

    it('WETH -> USDC', async () => {
      await testPricing(
        olo,
        network,
        blockNumber,
        'WETH',
        'USDC',
        steps('WETH', 100n),
      );
    });

    it('USDC -> WETH', async () => {
      await testPricing(
        olo,
        network,
        blockNumber,
        'USDC',
        'WETH',
        steps('USDC', 1n),
      );
    });

    it('getTopPoolsForToken', async () => {
      const pools = await olo.getTopPoolsForToken(tokens['WETH'].address, 10);
      console.log('WETH top pools:', JSON.stringify(pools, null, 2));
      checkPoolsLiquidity(pools, tokens['WETH'].address, dexKey);
    });
  });
});
