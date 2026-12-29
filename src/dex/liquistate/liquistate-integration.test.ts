/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { DummyDexHelper } from '../../dex-helper/index';
import { Network, SwapSide } from '../../constants';
import { BI_POWS } from '../../bigint-constants';
import { Liquistate } from './liquistate';
import { checkPoolPrices, checkPoolsLiquidity } from '../../../tests/utils';
import { Tokens } from '../../../tests/constants-e2e';
import { curveIface, LiquistateEventPool } from './liquistate-pool';
import { getSellOutput } from './liquistate-math';
import { uint256ToBigInt } from '../../lib/decoders';

const POC_CURVE = '0x89fe29295462a4a74113412eec38f5d71efefc6b';

// Exact on-chain quote: BondingCurve.quoteBuy(quoteIn).tokenOut
async function onChainBuyQuotes(
  liquistate: Liquistate,
  blockNumber: number,
  amounts: bigint[],
): Promise<bigint[]> {
  const results = await liquistate.dexHelper.multiWrapper.aggregate<bigint>(
    amounts.slice(1).map(amount => ({
      target: POC_CURVE,
      callData: curveIface.encodeFunctionData('quoteBuy', [amount]),
      decodeFunction: uint256ToBigInt,
    })),
    blockNumber,
  );
  return [0n, ...results];
}

async function testPricing(
  liquistate: Liquistate,
  blockNumber: number,
  srcSymbol: string,
  destSymbol: string,
  amounts: bigint[],
) {
  const tokens = Tokens[Network.MAINNET];
  const pools = await liquistate.getPoolIdentifiers(
    tokens[srcSymbol],
    tokens[destSymbol],
    SwapSide.SELL,
    blockNumber,
  );
  console.log(`${srcSymbol} <> ${destSymbol} Pool Identifiers: `, pools);
  expect(pools).toEqual([`liquistate_${POC_CURVE}`]);

  const poolPrices = await liquistate.getPricesVolume(
    tokens[srcSymbol],
    tokens[destSymbol],
    amounts,
    SwapSide.SELL,
    blockNumber,
    pools,
  );
  console.log(`${srcSymbol} <> ${destSymbol} Pool Prices: `, poolPrices);
  expect(poolPrices).not.toBeNull();
  checkPoolPrices(poolPrices!, amounts, SwapSide.SELL, 'Liquistate');
  return poolPrices![0].prices;
}

describe('Liquistate', function () {
  const dexKey = 'Liquistate';
  const network = Network.MAINNET;
  const dexHelper = new DummyDexHelper(network);
  let blockNumber: number;
  let liquistate: Liquistate;

  // evenly spaced, as checkPoolPrices compares marginal prices
  const amountsEth = Array.from(
    { length: 11 },
    (_, i) => BigInt(i) * BI_POWS[16],
  );
  // 18-decimals coin; ~5.7e-9 ETH each at current reserves
  const amountsCoin = Array.from(
    { length: 11 },
    (_, i) => BigInt(i) * 1_000_000n * BI_POWS[18],
  );

  beforeAll(async () => {
    blockNumber = await dexHelper.web3Provider.eth.getBlockNumber();
    liquistate = new Liquistate(network, dexKey, dexHelper);
    await liquistate.initializePricing(blockNumber);
  });

  it('ETH -> POC matches on-chain quoteBuy exactly', async () => {
    const prices = await testPricing(
      liquistate,
      blockNumber,
      'ETH',
      'POC',
      amountsEth,
    );
    const expected = await onChainBuyQuotes(
      liquistate,
      blockNumber,
      amountsEth,
    );
    console.log('local  :', prices.map(String));
    console.log('onchain:', expected.map(String));
    expect(prices).toEqual(expected);
  });

  it('WETH -> POC matches on-chain quoteBuy exactly', async () => {
    const prices = await testPricing(
      liquistate,
      blockNumber,
      'WETH',
      'POC',
      amountsEth,
    );
    const expected = await onChainBuyQuotes(
      liquistate,
      blockNumber,
      amountsEth,
    );
    expect(prices).toEqual(expected);
  });

  it('POC -> ETH SELL prices', async () => {
    await testPricing(liquistate, blockNumber, 'POC', 'ETH', amountsCoin);
  });

  it('BUY side is not supported', async () => {
    const tokens = Tokens[network];
    const pools = await liquistate.getPoolIdentifiers(
      tokens['ETH'],
      tokens['POC'],
      SwapSide.BUY,
      blockNumber,
    );
    expect(pools).toEqual([]);
  });

  // The curve has no sell quote view, so the sell math is checked against
  // real Sell events: state one block earlier must give the exact quoteOut.
  it('sell math matches historical Sell events exactly', async () => {
    const pool = (liquistate as any).pools[POC_CURVE] as LiquistateEventPool;
    const sellTopic = curveIface.getEventTopic('Sell');
    const sellBlocks = [26609195, 26609207, 26609216, 26614243];
    for (const bn of sellBlocks) {
      const logs = await dexHelper.provider.getLogs({
        address: POC_CURVE,
        topics: [sellTopic],
        fromBlock: bn,
        toBlock: bn,
      });
      expect(logs.length).toBe(1);
      const ev = curveIface.parseLog(logs[0]);
      const before = await pool.generateState(bn - 1);
      const local = getSellOutput(
        pool.info,
        before,
        BigInt(ev.args.tokenIn.toString()),
      );
      console.log(
        `block ${bn}: tokenIn ${ev.args.tokenIn} chain quoteOut ${ev.args.quoteOut} local ${local}`,
      );
      expect(local).toEqual(BigInt(ev.args.quoteOut.toString()));
    }
  });

  it('getTopPoolsForToken', async function () {
    const newLiquistate = new Liquistate(network, dexKey, dexHelper);
    const poolLiquidity = await newLiquistate.getTopPoolsForToken(
      Tokens[network]['POC'].address,
      10,
    );
    console.log('POC Top Pools:', poolLiquidity);
    checkPoolsLiquidity(poolLiquidity, Tokens[network]['POC'].address, dexKey);
  });

  const buyGas = async (amounts: bigint[]) => {
    const tokens = Tokens[network];
    const pp = await liquistate.getPricesVolume(
      tokens['ETH'],
      tokens['POC'],
      amounts,
      SwapSide.SELL,
      blockNumber,
    );
    expect(pp).not.toBeNull();
    return pp![0].gasCost;
  };

  it('plain buys are quoted at 160k gas, buys that can graduate at 800k', async () => {
    const eth = (n: number) => BigInt(Math.round(n * 1000)) * 10n ** 15n;
    const gas = await buyGas([
      0n,
      eth(0.01),
      eth(0.1),
      eth(1),
      eth(5),
      eth(10),
    ]);
    console.log('ETH -> POC buy gasCost:', gas);
    expect(gas).toEqual([0, 160_000, 160_000, 160_000, 160_000, 800_000]);
  });

  it('buys fall back to 800k gas when the oracle price is missing or stale', async () => {
    const dex = liquistate as any;
    const saved = dex.quoteUsdPrices[0];
    expect(saved).toBeDefined();
    const amounts = [0n, 10n ** 16n];
    try {
      dex.quoteUsdPrices[0] = { ...saved, at: Date.now() - 11 * 60_000 };
      expect(await buyGas(amounts)).toEqual(800_000);
      delete dex.quoteUsdPrices[0];
      expect(await buyGas(amounts)).toEqual(800_000);
    } finally {
      dex.quoteUsdPrices[0] = saved;
    }
    expect(await buyGas(amounts)).toEqual([0, 160_000]);
  });

  it('curves carry their graduation threshold and launch supply', async () => {
    const pool = (liquistate as any).pools[POC_CURVE] as LiquistateEventPool;
    expect(pool.info.gradMcapUsd).toEqual(50_000n * 10n ** 18n);
    expect(pool.info.launchSupply).toEqual(10n ** 27n);
  });

  it('sells keep the 120k gas quote', async () => {
    const tokens = Tokens[network];
    const pp = await liquistate.getPricesVolume(
      tokens['POC'],
      tokens['ETH'],
      amountsCoin,
      SwapSide.SELL,
      blockNumber,
    );
    expect(pp![0].gasCost).toEqual(120_000);
  });
});
