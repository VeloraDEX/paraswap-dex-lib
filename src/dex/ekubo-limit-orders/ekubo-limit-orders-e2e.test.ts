/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { StaticJsonRpcProvider } from '@ethersproject/providers';
import { Holders, Tokens } from '../../../tests/constants-e2e';
import { testE2E } from '../../../tests/utils-e2e';
import { generateConfig } from '../../config';
import { ContractMethod, Network, SwapSide } from '../../constants';
import { DEX_KEY } from './config';

// Simulates swaps against the orders that rest at the latest block, so a pair
// is only tradable here while makers have orders on the side it takes. The
// same swaps run against orders placed for the purpose, on a local fork, in
// ekubo-limit-orders-fork.test.ts.
//
// Select a funded direction with e.g. EKUBO_LIMIT_ORDERS_LIVE_PAIR=USDC-ETH.
// Empty books cannot be tested against the latest block. Exact input only.
const livePair = process.env.EKUBO_LIMIT_ORDERS_LIVE_PAIR?.toUpperCase();
const testConfigs: Partial<
  Record<Network, { symbol: string; amount: bigint }[][]>
> = {
  [Network.MAINNET]: [
    [
      { symbol: 'ETH', amount: 10n ** 15n },
      { symbol: 'USDC', amount: 10n ** 6n },
    ],
    [
      { symbol: 'USDC', amount: 10n ** 6n },
      { symbol: 'USDT', amount: 10n ** 6n },
    ],
  ],
};

Object.entries(testConfigs).forEach(([networkStr, pairs]) => {
  const network = Number(networkStr);

  describe(`${DEX_KEY} E2E, ${generateConfig(network).networkName}`, () => {
    const tokens = Tokens[network];
    const holders = Holders[network];
    const provider = new StaticJsonRpcProvider(
      generateConfig(network).privateHttpProvider,
      network,
    );

    describe(`${SwapSide.SELL} ${ContractMethod.swapExactAmountIn}`, () => {
      pairs!.forEach(pair =>
        [pair, [...pair].reverse()].forEach(([src, dest]) => {
          const run =
            livePair === [src.symbol, dest.symbol].join('-') ? it : it.skip;
          run(`${src.symbol} -> ${dest.symbol}`, () =>
            testE2E(
              tokens[src.symbol],
              tokens[dest.symbol],
              holders[src.symbol],
              String(src.amount),
              SwapSide.SELL,
              DEX_KEY,
              ContractMethod.swapExactAmountIn,
              network,
              provider,
            ),
          );
        }),
      );
    });
  });
});
