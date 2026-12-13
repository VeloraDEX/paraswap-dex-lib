/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { testE2E } from '../../../tests/utils-e2e';
import { Tokens, Holders } from '../../../tests/constants-e2e';
import { Network, ContractMethod, SwapSide } from '../../constants';
import { StaticJsonRpcProvider } from '@ethersproject/providers';
import { generateConfig } from '../../config';
import type { Token } from '../../types';

// startup reads every launch from the deploy block, then the swap simulates on Tenderly
jest.setTimeout(600 * 1000);

// FloorAmm is exact-in only (no exact-out entry point), so only SwapSide.SELL routes. A launch trades against its quote:
// these cases buy the launch token with the quote and sell it back.

type Launch = {
  token: Token;
  quoteSymbol: string;
  quoteAmount: string;
  tokenAmount: string;
};

const launches: Partial<Record<Network, Launch[]>> = {
  [Network.BASE]: [
    {
      token: {
        address: '0x15ed254948832a516d91a8ede7758dd9f0f69b3c',
        decimals: 18,
      },
      quoteSymbol: 'ETH',
      quoteAmount: '180000000000000',
      tokenAmount: '30259092000000000000',
    },
  ],
};

describe('FloorAmm E2E', () => {
  const dexKey = 'FloorAmm';
  const side = SwapSide.SELL;
  const contractMethods = [ContractMethod.swapExactAmountIn];

  Object.entries(launches).forEach(([networkKey, list]) => {
    const network = Number(networkKey) as Network;
    const provider = new StaticJsonRpcProvider(
      generateConfig(network).privateHttpProvider,
      network,
    );
    const tokens = Tokens[network];
    const holders = Holders[network];

    describe(`${network}`, () => {
      list!.forEach(({ token, quoteSymbol, quoteAmount, tokenAmount }) => {
        const quote = tokens[quoteSymbol];
        contractMethods.forEach(contractMethod => {
          describe(`${contractMethod}`, () => {
            it(`${quoteSymbol} -> ${token.address}`, async () => {
              await testE2E(
                quote,
                token,
                holders[quoteSymbol],
                quoteAmount,
                side,
                dexKey,
                contractMethod,
                network,
                provider,
              );
            });
            it(`${token.address} -> ${quoteSymbol}`, async () => {
              await testE2E(
                token,
                quote,
                holders[quoteSymbol],
                tokenAmount,
                side,
                dexKey,
                contractMethod,
                network,
                provider,
              );
            });
          });
        });
      });
    });
  });
});
