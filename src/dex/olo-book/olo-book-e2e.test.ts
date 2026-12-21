import dotenv from 'dotenv';
dotenv.config();

import { testE2E } from '../../../tests/utils-e2e';
import { Tokens, Holders } from '../../../tests/constants-e2e';
import { Network, ContractMethod, SwapSide } from '../../constants';
import { StaticJsonRpcProvider } from '@ethersproject/providers';
import { generateConfig } from '../../config';

// Needs HTTP_PROVIDER_1 (eth_getLogs over the book's history) and Tenderly
// (TENDERLY_TOKEN, TENDERLY_ACCOUNT_ID, TENDERLY_PROJECT). SELL only: BUY is
// not supported in this version. The amounts are within the books' depth on
// the day they were written; a book thinner than them prices 0. WETH -> USDC
// takes pending Flip to Make flips (a router FLIPS hop through swapRoute).

describe('OloBook E2E', () => {
  const dexKey = 'OloBook';

  describe('Mainnet', () => {
    const network = Network.MAINNET;
    const tokens = Tokens[network];
    const holders = Holders[network];
    const provider = new StaticJsonRpcProvider(
      generateConfig(network).privateHttpProvider,
      network,
    );

    const cases: [string, string, string][] = [
      ['ETH', 'USDT', '100000000000000000'], // native in, wrapped by the executor
      ['WETH', 'USDT', '500000000000000000'],
      ['USDT', 'WETH', '100000000'],
      ['USDT', 'ETH', '100000000'], // native out, unwrapped by the executor
      ['USDC', 'USDT', '1000000000'],
      ['WETH', 'USDC', '1000000000000000000'], // pending flips only
    ];

    describe(ContractMethod.swapExactAmountIn, () => {
      cases.forEach(([src, dest, amount]) => {
        it(`${src} -> ${dest}`, async () => {
          await testE2E(
            tokens[src],
            tokens[dest],
            holders[src],
            amount,
            SwapSide.SELL,
            dexKey,
            ContractMethod.swapExactAmountIn,
            network,
            provider,
          );
        });
      });
    });
  });
});
