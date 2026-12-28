/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { testE2E } from '../../../tests/utils-e2e';
import {
  Tokens,
  Holders,
  NativeTokenSymbols,
} from '../../../tests/constants-e2e';
import { Network, ContractMethod, SwapSide } from '../../constants';
import { StaticJsonRpcProvider } from '@ethersproject/providers';
import { generateConfig } from '../../config';

describe('BoltLiquidity E2E', () => {
  const dexKey = 'BoltLiquidity';

  describe('Arbitrum', () => {
    const network = Network.ARBITRUM;
    const tokens = Tokens[network];
    const holders = Holders[network];
    const provider = new StaticJsonRpcProvider(
      generateConfig(network).privateHttpProvider,
      network,
    );
    const nativeTokenSymbol = NativeTokenSymbols[network];

    // Bolt Liquidity only sells; amounts stay well inside the pools' reserves
    const swaps: [string, string, string][] = [
      [nativeTokenSymbol, 'USDC', '50000000000000000'],
      ['USDC', nativeTokenSymbol, '10000000'],
      ['USDC', 'WETH', '10000000'],
      ['WETH', 'USDC', '50000000000000000'],
    ];

    describe(ContractMethod.swapExactAmountIn, () => {
      swaps.forEach(([srcSymbol, destSymbol, amount]) =>
        it(`${srcSymbol} -> ${destSymbol}`, async () => {
          await testE2E(
            tokens[srcSymbol],
            tokens[destSymbol],
            holders[srcSymbol],
            amount,
            SwapSide.SELL,
            dexKey,
            ContractMethod.swapExactAmountIn,
            network,
            provider,
          );
        }),
      );
    });
  });
});
