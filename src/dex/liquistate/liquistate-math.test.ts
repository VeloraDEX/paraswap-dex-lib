import { getBuyOutput, getSellOutput } from './liquistate-math';
import { PoolState } from './types';

const info = { virtualQuote: 5186686122502610632n };
const state: PoolState = {
  realQuote: 262739794875574103n,
  tokenReserve: 951785784620413214673415540n,
  feeBps: 200,
  graduated: false,
};

describe('Liquistate curve math', () => {
  it('buy: fee on input, floor rounding', () => {
    const quoteIn = 10n ** 16n;
    const net = quoteIn - (quoteIn * 200n) / 10_000n;
    const expected =
      (state.tokenReserve * net) / (info.virtualQuote + state.realQuote + net);
    expect(getBuyOutput(info, state, quoteIn)).toEqual(expected);
  });

  it('sell: fee on gross output, floor rounding', () => {
    const tokenIn = 10n ** 24n;
    const gross =
      ((info.virtualQuote + state.realQuote) * tokenIn) /
      (state.tokenReserve + tokenIn);
    expect(getSellOutput(info, state, tokenIn)).toEqual(
      gross - (gross * 200n) / 10_000n,
    );
  });

  it('sell above real quote returns 0 (curve reverts)', () => {
    expect(getSellOutput(info, state, state.tokenReserve * 10n)).toEqual(0n);
  });

  it('zero fee coin', () => {
    const s = { ...state, feeBps: 0 };
    expect(getSellOutput(info, s, 10n ** 24n)).toBeGreaterThan(
      getSellOutput(info, state, 10n ** 24n),
    );
  });

  it('graduated curve and zero amounts return 0', () => {
    const g = { ...state, graduated: true };
    expect(getBuyOutput(info, g, 10n ** 18n)).toEqual(0n);
    expect(getSellOutput(info, g, 10n ** 24n)).toEqual(0n);
    expect(getBuyOutput(info, state, 0n)).toEqual(0n);
    expect(getSellOutput(info, state, 0n)).toEqual(0n);
  });
});

import { buyGraduates, marketCapUsdAfterBuy } from './liquistate-math';

describe('Liquistate graduation check for buy gas', () => {
  // POC curve reserves, ETH at about $1,549, graduation at $50K.
  const gInfo = {
    virtualQuote: 5186686122502610632n,
    launchSupply: 10n ** 27n,
    gradMcapUsd: 50_000n * 10n ** 18n,
  };
  const gState: PoolState = {
    realQuote: 310783824401860681n,
    tokenReserve: 943467844771601245323450572n,
    feeBps: 200,
    graduated: false,
  };
  const px = 1548870400000000000000n;
  const eth = (n: number) => BigInt(Math.round(n * 1000)) * 10n ** 15n;

  it('market cap after a buy matches the curve formula', () => {
    // A buy that rounds to 0 tokens out reverts on the curve.
    expect(marketCapUsdAfterBuy(gInfo, gState, 0n, px, 18)).toEqual(0n);
    const mcap = marketCapUsdAfterBuy(gInfo, gState, 10n ** 14n, px, 18);
    expect(mcap / 10n ** 18n).toBeGreaterThanOrEqual(9020n);
    expect(mcap / 10n ** 18n).toBeLessThan(9030n);
  });

  it('small buys do not graduate, large buys do', () => {
    expect(buyGraduates(gInfo, gState, eth(0.1), px, 18, 500)).toBe(false);
    expect(buyGraduates(gInfo, gState, eth(5), px, 18, 500)).toBe(false);
    expect(buyGraduates(gInfo, gState, eth(8), px, 18, 500)).toBe(true);
    expect(buyGraduates(gInfo, gState, eth(10), px, 18, 500)).toBe(true);
  });

  it('the margin treats buys close to graduation as graduating', () => {
    // 7.4 ETH lands at about $48.5K at the current price, about $51.0K
    // with the 5% margin.
    expect(buyGraduates(gInfo, gState, eth(7.4), px, 18, 0)).toBe(false);
    expect(buyGraduates(gInfo, gState, eth(7.4), px, 18, 500)).toBe(true);
  });

  it('unknown graduation params or oracle price count as graduating', () => {
    expect(
      buyGraduates(
        { virtualQuote: gInfo.virtualQuote },
        gState,
        eth(0.1),
        px,
        18,
        500,
      ),
    ).toBe(true);
    expect(buyGraduates(gInfo, gState, eth(0.1), undefined, 18, 500)).toBe(
      true,
    );
    expect(buyGraduates(gInfo, gState, eth(0.1), 0n, 18, 500)).toBe(true);
  });
});
