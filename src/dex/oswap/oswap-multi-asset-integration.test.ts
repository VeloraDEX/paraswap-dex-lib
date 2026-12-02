import 'dotenv/config';
import { Interface } from '@ethersproject/abi';
import { Contract } from '@ethersproject/contracts';
import { DummyDexHelper } from '../../dex-helper';
import { Network, SwapSide } from '../../constants';
import ABI from '../../abi/oswap/multi-asset.abi.json';
import { OSwapConfig } from './config';
import { OSwap } from './oswap';

jest.setTimeout(120000);

// Independent direct contract reads check conversion, quote units and reserve
// bounds for each deployed pair. E2E tests also execute the resulting routes.
describe('OSwap deployed multi-asset interfaces', () => {
  const helper = new DummyDexHelper(Network.MAINNET);
  const dex = new OSwap(Network.MAINNET, 'OSwap', helper);
  const iface = new Interface(ABI);
  let block: number;
  beforeAll(async () => {
    block = await helper.provider.getBlockNumber();
  });

  for (const pool of OSwapConfig.OSwap[Network.MAINNET].pools.filter(
    p => p.multiAsset,
  )) {
    it(`quotes ${pool.id} at one block in both directions and sides`, async () => {
      const state = await dex.eventPools[pool.id].generateState(block);
      const arm = new Contract(pool.address, iface, helper.provider);
      const reserves = await arm.getReserves(pool.token1, { blockTag: block });
      expect([state.balance0, state.balance1]).toEqual(
        reserves.map((x: { toString(): string }) => x.toString()),
      );
      const tokens = [
        { address: pool.token0, decimals: pool.token0Decimals ?? 18 },
        { address: pool.token1, decimals: pool.token1Decimals ?? 18 },
      ];
      for (const side of [SwapSide.SELL, SwapSide.BUY]) {
        for (const direction of [0, 1]) {
          const src = tokens[direction];
          const dest = tokens[1 - direction];
          const amount =
            10n ** BigInt((side === SwapSide.SELL ? src : dest).decimals);
          const quote = await dex.getPricesVolume(
            src,
            dest,
            [0n, amount],
            side,
            block,
            [pool.id],
          );
          expect(quote).not.toBeNull();
          expect(quote![0].prices[0]).toBe(0n);
          const toShares =
            side === SwapSide.SELL ? direction === 0 : direction !== 0;
          let converted: bigint;
          if (state.peggedToLiquidityAsset) {
            const inputDecimals = toShares
              ? tokens[0].decimals
              : tokens[1].decimals;
            const outputDecimals = toShares
              ? tokens[1].decimals
              : tokens[0].decimals;
            converted =
              (amount * 10n ** BigInt(outputDecimals)) /
              10n ** BigInt(inputDecimals);
          } else {
            const adapter = new Contract(
              state.adapter!,
              iface,
              helper.provider,
            );
            converted = (
              await adapter[toShares ? 'convertToShares' : 'convertToAssets'](
                amount,
                { blockTag: block },
              )
            ).toBigInt();
          }
          const scale = 10n ** 36n;
          const price =
            side === SwapSide.SELL
              ? direction === 0
                ? (converted * scale) / BigInt(state.sellPrice!)
                : (converted * BigInt(state.buyPrice!)) / scale
              : direction === 0
              ? (converted * BigInt(state.sellPrice!)) / scale + 3n
              : (converted * scale) / BigInt(state.buyPrice!) + 3n;
          const output = side === SwapSide.SELL ? price : amount;
          const available = BigInt(
            direction === 0 ? state.balance1 : state.balance0,
          );
          const limit = BigInt(
            direction === 0
              ? state.sellLiquidityRemaining!
              : state.buyLiquidityRemaining!,
          );
          expect(quote![0].unit).toBe(state.paused ? 0n : price);
          expect(quote![0].prices[1]).toBe(
            state.paused || output > available || output > limit ? 0n : price,
          );
        }
      }
    });
  }
});
