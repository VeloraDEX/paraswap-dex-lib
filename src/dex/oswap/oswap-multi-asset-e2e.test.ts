import 'dotenv/config';
import { testE2E } from '../../../tests/utils-e2e';
import { ContractMethod, Network, SwapSide } from '../../constants';
import { OSwapConfig } from './config';
import { DummyDexHelper } from '../../dex-helper';
import { OSwap } from './oswap';

// Run through Velora's route builder, executor and Tenderly simulation, with
// the pair identifier pinned so a legacy pool cannot hide a broken new pool.
describe('OSwap multi-asset E2E', () => {
  const network = Network.MAINNET;
  const helper = new DummyDexHelper(network);
  const dex = new OSwap(network, 'OSwap', helper);
  for (const pool of OSwapConfig.OSwap[network].pools.filter(
    p => p.multiAsset,
  )) {
    const liquidity = {
      address: pool.token0,
      decimals: pool.token0Decimals ?? 18,
    };
    const base = { address: pool.token1, decimals: pool.token1Decimals ?? 18 };
    describe(pool.id, () => {
      for (const side of [SwapSide.SELL, SwapSide.BUY]) {
        for (const [src, dest] of [
          [liquidity, base],
          [base, liquidity],
        ]) {
          it(`${side} ${src.address} -> ${dest.address}: executes or rejects insufficient reserves`, async () => {
            const token = side === SwapSide.SELL ? src : dest;
            const amount = token.decimals === 6 ? 1000000n : 10n ** 12n;
            const block = await helper.provider.getBlockNumber();
            const quote = await dex.getPricesVolume(
              src,
              dest,
              [amount],
              side,
              block,
              [pool.id],
            );
            expect(quote).not.toBeNull();
            if (quote![0].prices[0] === 0n) {
              const state = await dex.eventPools[pool.id].generateState(block);
              const capacity = BigInt(
                dest.address === pool.token0 ? state.balance0 : state.balance1,
              );
              const limit = BigInt(
                dest.address === pool.token0
                  ? state.buyLiquidityRemaining!
                  : state.sellLiquidityRemaining!,
              );
              // Rebasing tokens can leave dust rather than an exactly zero balance.
              const output =
                side === SwapSide.BUY
                  ? amount
                  : (quote![0].unit * amount) / 10n ** BigInt(src.decimals);
              expect(state.paused || output > capacity || output > limit).toBe(
                true,
              );
              return;
            }
            await testE2E(
              src,
              dest,
              pool.address,
              amount.toString(),
              side,
              'OSwap',
              side === SwapSide.SELL
                ? ContractMethod.swapExactAmountIn
                : ContractMethod.swapExactAmountOut,
              network,
              helper.provider,
              { OSwap: [pool.id] },
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              { assertAmounts: true, pinBlockTimestamp: true },
            );
          });
        }
      }
    });
  }
});
