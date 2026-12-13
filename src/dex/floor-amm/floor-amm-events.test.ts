/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { Network } from '../../constants';
import { DummyDexHelper } from '../../dex-helper/index';
import { testEventSubscriber } from '../../../tests/utils-events';
import { FloorAmmConfig } from './config';
import { FloorAmmEventPool } from './floor-amm-pool';
import type { LaunchMeta, PoolState } from './types';

jest.setTimeout(50 * 1000);

// A launch's state is its book, read from the `launchBook` and `launchFeeCurve` views at a block. Each case below is a
// block where the FloorAmm proxy emitted logs for the launch (its trades); the pool re-reads the book at that block and
// must equal the views read there.

type Case = {
  meta: LaunchMeta;
  quoteDecimals: number;
  /** event name -> blocks with that event for the launch */
  events: Record<string, number[]>;
};

const cases: Partial<Record<Network, Case[]>> = {
  [Network.BASE]: [
    {
      meta: {
        id: 1n,
        token: '0x15ed254948832a516d91a8ede7758dd9f0f69b3c',
        quote: '0x0000000000000000000000000000000000000000', // ETH
        listed: true,
      },
      quoteDecimals: 18,
      events: {
        'Trade (buy)': [64752815, 64755626, 64799700],
        'Trade (sell)': [64752706, 64752859, 64755664],
      },
    },
  ],
};

describe('FloorAmm EventPool', function () {
  const dexKey = 'FloorAmm';

  Object.entries(cases).forEach(([networkKey, launches]) => {
    const network = Number(networkKey) as Network;
    const dexHelper = new DummyDexHelper(network);
    const logger = dexHelper.getLogger(dexKey);
    const { floorAmm } = FloorAmmConfig[dexKey][network];

    describe(`${network}`, () => {
      launches!.forEach(({ meta, quoteDecimals, events }) => {
        describe(`launch ${meta.id}`, () => {
          let pool: FloorAmmEventPool;

          beforeEach(() => {
            pool = new FloorAmmEventPool(
              dexKey,
              dexHelper,
              floorAmm,
              meta,
              quoteDecimals,
              logger,
            );
          });

          Object.entries(events).forEach(([eventName, blockNumbers]) => {
            describe(eventName, () => {
              blockNumbers.forEach(blockNumber => {
                it(`State after ${blockNumber}`, async function () {
                  await testEventSubscriber<PoolState>(
                    pool,
                    pool.addressesSubscribed,
                    (b: number) => pool.generateState(b) as Promise<PoolState>,
                    blockNumber,
                    `${dexKey}_${network}_${meta.id}`,
                    dexHelper.provider,
                  );
                });
              });
            });
          });
        });
      });
    });
  });
});
