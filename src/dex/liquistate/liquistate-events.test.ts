/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { LiquistateEventPool } from './liquistate-pool';
import { Network } from '../../constants';
import { Address } from '../../types';
import { DummyDexHelper } from '../../dex-helper/index';
import { testEventSubscriber } from '../../../tests/utils-events';
import { CurveInfo, PoolState, QuoteType } from './types';

jest.setTimeout(50 * 1000);

async function fetchPoolState(
  pool: LiquistateEventPool,
  blockNumber: number,
): Promise<PoolState> {
  return pool.generateState(blockNumber);
}

// eventName -> blockNumbers
type EventMappings = Record<string, number[]>;

// POC coin, ETH-quoted curve
const POC_CURVE: CurveInfo = {
  curve: '0x89fe29295462a4a74113412eec38f5d71efefc6b',
  coin: '0xde24e62a995c538f35e8affa7081a50823b9660b',
  quoteType: QuoteType.ETH,
  quoteToken: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  virtualQuote: 5186686122502610632n,
  launchedAt: 1797014759,
};

describe('Liquistate EventPool Mainnet', function () {
  const dexKey = 'Liquistate';
  const network = Network.MAINNET;
  const dexHelper = new DummyDexHelper(network);
  const logger = dexHelper.getLogger(dexKey);
  let liquistatePool: LiquistateEventPool;

  const eventsToTest: Record<Address, EventMappings> = {
    [POC_CURVE.curve]: {
      Buy: [26609203, 26609209, 26610799, 26610886, 26610950],
      Sell: [26609195, 26609207, 26609216, 26614243],
    },
  };

  beforeEach(async () => {
    liquistatePool = new LiquistateEventPool(
      dexKey,
      network,
      dexHelper,
      logger,
      POC_CURVE,
    );
  });

  Object.entries(eventsToTest).forEach(
    ([poolAddress, events]: [string, EventMappings]) => {
      describe(`Events for ${poolAddress}`, () => {
        Object.entries(events).forEach(
          ([eventName, blockNumbers]: [string, number[]]) => {
            describe(`${eventName}`, () => {
              blockNumbers.forEach((blockNumber: number) => {
                it(`State after ${blockNumber}`, async function () {
                  await testEventSubscriber(
                    liquistatePool,
                    liquistatePool.addressesSubscribed,
                    (_blockNumber: number) =>
                      fetchPoolState(liquistatePool, _blockNumber),
                    blockNumber,
                    `${dexKey}_${poolAddress}`,
                    dexHelper.provider,
                  );
                });
              });
            });
          },
        );
      });
    },
  );
});
