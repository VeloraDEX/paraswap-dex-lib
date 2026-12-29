import dotenv from 'dotenv';
dotenv.config();

import { DummyDexHelper } from '../../dex-helper/index';
import { Network, SwapSide, ETHER_ADDRESS } from '../../constants';
import { Liquistate } from './liquistate';
import { curveIface } from './liquistate-pool';
import { QuoteType } from './types';
import { Tokens } from '../../../tests/constants-e2e';

jest.setTimeout(60 * 1000);

const POC = '0xde24e62a995c538f35e8affa7081a50823b9660b';
const POC_CURVE = '0x89fe29295462a4a74113412eec38f5d71efefc6b';
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const RECIPIENT = '0x7e57000000000000000000000000000000000001';
const EXECUTOR = '0x7e57000000000000000000000000000000000003';
const WETH = Tokens[Network.MAINNET]['WETH'].address;

describe('Liquistate getDexParam without pricing state', () => {
  const network = Network.MAINNET;
  let dex: Liquistate;

  beforeEach(() => {
    // Fresh instance: initializePricing is never called.
    dex = new Liquistate(network, 'Liquistate', new DummyDexHelper(network));
  });

  const param = (src: string, dest: string) =>
    dex.getDexParam(
      src,
      dest,
      '1000000',
      '1',
      RECIPIENT,
      { exchange: POC_CURVE },
      SwapSide.SELL,
      EXECUTOR,
    );

  it('ETH -> POC encodes buy(recipient)', async () => {
    const p = await param(ETHER_ADDRESS, POC);
    expect(p.exchangeData.slice(0, 10)).toEqual(
      curveIface.getSighash('buy(address)'),
    );
    expect(p.needUnwrapNative).toBe(true);
  });

  it('POC -> WETH encodes sell with the executor as recipient', async () => {
    const p = await param(POC, WETH);
    const decoded = curveIface.decodeFunctionData('sell', p.exchangeData);
    expect(decoded.recipient.toLowerCase()).toEqual(EXECUTOR);
    expect(p.dexFuncHasRecipient).toBe(false);
  });

  it('USDC -> POC on a USDC-quoted curve encodes buyWithToken', async () => {
    jest.spyOn(dex as any, 'fetchCurveStatics').mockResolvedValue([
      {
        curve: POC_CURVE,
        coin: POC,
        quoteType: QuoteType.USDC,
        quoteToken: USDC,
        virtualQuote: 1n,
        launchedAt: 0,
        graduated: false,
      },
    ]);
    const buy = await param(USDC, POC);
    expect(buy.exchangeData.slice(0, 10)).toEqual(
      curveIface.getSighash('buyWithToken(uint256,address)'),
    );
    expect(buy.needUnwrapNative).toBe(false);
    const sell = await param(POC, USDC);
    expect(sell.exchangeData.slice(0, 10)).toEqual(
      curveIface.getSighash('sell(uint256,address)'),
    );
    expect(sell.needUnwrapNative).toBe(false);
    expect(sell.dexFuncHasRecipient).toBe(true);
  });

  it('refuses a pair that does not match the curve', async () => {
    await expect(param(USDC, POC)).rejects.toThrow(/does not match curve/);
    await expect(param(POC, USDC)).rejects.toThrow(/does not match curve/);
  });

  it('throws when the curve cannot be resolved', async () => {
    jest
      .spyOn(dex as any, 'fetchCurveStatics')
      .mockRejectedValue(new Error('rpc down'));
    await expect(param(ETHER_ADDRESS, POC)).rejects.toThrow(
      /cannot resolve curve/,
    );
  });
});

describe('Liquistate curve initialization failure', () => {
  it('leaves a failed curve unregistered so discovery retries it', async () => {
    const network = Network.MAINNET;
    const dex: any = new Liquistate(
      network,
      'Liquistate',
      new DummyDexHelper(network),
    );
    const blockNumber = await dex.dexHelper.provider.getBlockNumber();
    const proto = Object.getPrototypeOf(
      Object.getPrototypeOf(
        new (require('./liquistate-pool').LiquistateEventPool)(
          'Liquistate',
          network,
          dex.dexHelper,
          dex.logger,
          {
            curve: POC_CURVE,
            coin: POC,
            quoteType: QuoteType.ETH,
            quoteToken: ETHER_ADDRESS,
            virtualQuote: 1n,
            launchedAt: 0,
          },
        ),
      ),
    );
    const spy = jest
      .spyOn(proto, 'initialize')
      .mockRejectedValueOnce(new Error('init failed'));
    await dex.addCurves([POC_CURVE], blockNumber);
    expect(dex.pools[POC_CURVE]).toBeUndefined();
    expect(dex.curveOfCoin[POC]).toBeUndefined();

    spy.mockRestore();
    await dex.addCurves([POC_CURVE], blockNumber);
    expect(dex.pools[POC_CURVE]).toBeDefined();
    expect(dex.curveOfCoin[POC]).toEqual(POC_CURVE);
  });
});
