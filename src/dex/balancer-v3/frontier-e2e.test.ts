// npx jest src/dex/balancer-v3/frontier-e2e.test.ts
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
import { Token } from '../../types';

const ALCX_MAINNET: Token = {
  address: '0xdBdb4d16EdA451D0503b854CF79D55697F90c8DF',
  decimals: 18,
};

function testForNetwork(
  network: Network,
  dexKey: string,
  tokenASymbol: string,
  tokenBSymbol: string,
  tokenAAmount: string,
  tokenBAmount: string,
  nativeTokenAmount: string,
  testNative: boolean,
  poolIds?: string[],
  extraTokens?: Record<string, Token>,
) {
  const provider = new StaticJsonRpcProvider(
    generateConfig(network).privateHttpProvider,
    network,
  );
  const tokens: Record<string, Token> = {
    ...Tokens[network],
    ...extraTokens,
  };
  const holders = Holders[network] ?? {};
  const nativeTokenSymbol = NativeTokenSymbols[network];

  const poolIdentifiers = poolIds ? { [dexKey]: poolIds } : undefined;

  const sideToContractMethods = new Map([
    [SwapSide.SELL, [ContractMethod.swapExactAmountIn]],
    [SwapSide.BUY, [ContractMethod.swapExactAmountOut]],
  ]);

  describe(`${network}`, () => {
    sideToContractMethods.forEach((contractMethods, side) =>
      describe(`${side}`, () => {
        contractMethods.forEach((contractMethod: ContractMethod) => {
          describe(`${contractMethod}`, () => {
            if (testNative) {
              it(`${nativeTokenSymbol} -> ${tokenASymbol}`, async () => {
                await testE2E(
                  tokens[nativeTokenSymbol],
                  tokens[tokenASymbol],
                  holders[nativeTokenSymbol],
                  side === SwapSide.SELL ? nativeTokenAmount : tokenAAmount,
                  side,
                  dexKey,
                  contractMethod,
                  network,
                  provider,
                  poolIdentifiers,
                );
              });
              it(`${tokenASymbol} -> ${nativeTokenSymbol}`, async () => {
                await testE2E(
                  tokens[tokenASymbol],
                  tokens[nativeTokenSymbol],
                  holders[tokenASymbol],
                  side === SwapSide.SELL ? tokenAAmount : nativeTokenAmount,
                  side,
                  dexKey,
                  contractMethod,
                  network,
                  provider,
                  poolIdentifiers,
                );
              });
            }
            it(`${tokenASymbol} -> ${tokenBSymbol}`, async () => {
              await testE2E(
                tokens[tokenASymbol],
                tokens[tokenBSymbol],
                holders[tokenASymbol],
                side === SwapSide.SELL ? tokenAAmount : tokenBAmount,
                side,
                dexKey,
                contractMethod,
                network,
                provider,
                poolIdentifiers,
              );
            });
            it(`${tokenBSymbol} -> ${tokenASymbol}`, async () => {
              await testE2E(
                tokens[tokenBSymbol],
                tokens[tokenASymbol],
                holders[tokenBSymbol],
                side === SwapSide.SELL ? tokenBAmount : tokenAAmount,
                side,
                dexKey,
                contractMethod,
                network,
                provider,
                poolIdentifiers,
              );
            });
          });
        });
      }),
    );
  });
}

describe('Frontier E2E', () => {
  const dexKey = 'Frontier';

  describe('Mainnet', () => {
    const network = Network.MAINNET;

    describe('Weighted Pool (ALCX <> WETH)', () => {
      testForNetwork(
        network,
        dexKey,
        'ALCX',
        'WETH',
        '1000000000000000000',
        '50000000000000000',
        '50000000000000000',
        true,
        ['0x16b14c92bc1926d64a5ded68528a5135e4c00d23'],
        { ALCX: ALCX_MAINNET },
      );
    });

    describe('Direct Gyro E-CLP Pool (alETH <> wstETH)', () => {
      testForNetwork(
        network,
        dexKey,
        'alETH',
        'wstETH',
        '50000000000000000',
        '50000000000000000',
        '0',
        false,
        ['0x7c459fd051cb6506288a59b939f61709185be62a'],
      );
    });

    describe('Boosted Gyro E-CLP (WETH/ETH -> WBTC via BatchRouter)', () => {
      const provider = new StaticJsonRpcProvider(
        generateConfig(network).privateHttpProvider,
        network,
      );
      const tokens = Tokens[network];
      const holders = Holders[network];
      const poolIdentifiers = {
        [dexKey]: ['0x2114b89bc867a6e143954e154f7114359bdd51a7'],
      };

      it('SELL ETH -> WBTC', async () => {
        await testE2E(
          tokens.ETH,
          tokens.WBTC,
          holders.ETH,
          '50000000000000000',
          SwapSide.SELL,
          dexKey,
          ContractMethod.swapExactAmountIn,
          network,
          provider,
          poolIdentifiers,
        );
      });

      it('SELL WETH -> WBTC', async () => {
        await testE2E(
          tokens.WETH,
          tokens.WBTC,
          holders.WETH,
          '50000000000000000',
          SwapSide.SELL,
          dexKey,
          ContractMethod.swapExactAmountIn,
          network,
          provider,
          poolIdentifiers,
        );
      });

      it('BUY WBTC -> WETH', async () => {
        await testE2E(
          tokens.WBTC,
          tokens.WETH,
          holders.WBTC,
          '50000000000000000',
          SwapSide.BUY,
          dexKey,
          ContractMethod.swapExactAmountOut,
          network,
          provider,
          poolIdentifiers,
        );
      });
    });
  });

  describe('Base', () => {
    const network = Network.BASE;

    describe('Direct Stable Pool (cbETH <> wstETH)', () => {
      testForNetwork(
        network,
        dexKey,
        'cbETH',
        'wstETH',
        '50000000000000000',
        '50000000000000000',
        '0',
        false,
        ['0x1bfd9e31b5e9cc758484bb6b0789a270dfe04d9f'],
      );
    });

    describe('Direct Gyro E-CLP Pool (WETH <> USDC)', () => {
      testForNetwork(
        network,
        dexKey,
        'USDC',
        'WETH',
        '10000000',
        '5000000000000000',
        '5000000000000000',
        true,
        ['0xc2476d038d1f222f6b9364aab362679b415eec4c'],
      );
    });
  });
});
