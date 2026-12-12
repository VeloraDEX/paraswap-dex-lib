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

// Curves are exact-in only, so only SELL (swapExactAmountIn) is tested.
function testForNetwork(
  network: Network,
  dexKey: string,
  coinSymbol: string,
  coinAmount: string,
  nativeTokenAmount: string,
) {
  const provider = new StaticJsonRpcProvider(
    generateConfig(network).privateHttpProvider,
    network,
  );
  const tokens = Tokens[network];
  const holders = Holders[network];
  const nativeTokenSymbol = NativeTokenSymbols[network];
  const wrappedSymbol = 'WETH';
  const contractMethods = [ContractMethod.swapExactAmountIn];
  const side = SwapSide.SELL;

  describe(`${network}`, () => {
    contractMethods.forEach((contractMethod: ContractMethod) => {
      describe(`${contractMethod}`, () => {
        it(`${nativeTokenSymbol} -> ${coinSymbol}`, async () => {
          await testE2E(
            tokens[nativeTokenSymbol],
            tokens[coinSymbol],
            holders[nativeTokenSymbol],
            nativeTokenAmount,
            side,
            dexKey,
            contractMethod,
            network,
            provider,
          );
        });
        it(`${coinSymbol} -> ${nativeTokenSymbol}`, async () => {
          await testE2E(
            tokens[coinSymbol],
            tokens[nativeTokenSymbol],
            holders[coinSymbol],
            coinAmount,
            side,
            dexKey,
            contractMethod,
            network,
            provider,
          );
        });
        it(`${wrappedSymbol} -> ${coinSymbol}`, async () => {
          await testE2E(
            tokens[wrappedSymbol],
            tokens[coinSymbol],
            holders[wrappedSymbol],
            nativeTokenAmount,
            side,
            dexKey,
            contractMethod,
            network,
            provider,
          );
        });
        it(`${coinSymbol} -> ${wrappedSymbol}`, async () => {
          await testE2E(
            tokens[coinSymbol],
            tokens[wrappedSymbol],
            holders[coinSymbol],
            coinAmount,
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
}

describe('Liquistate E2E', () => {
  const dexKey = 'Liquistate';

  describe('Mainnet', () => {
    const network = Network.MAINNET;

    testForNetwork(
      network,
      dexKey,
      'POC',
      // 1M POC
      '1000000000000000000000000',
      // 0.01 ETH
      '10000000000000000',
    );
  });
});
