/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { OloBookEventPool } from './olo-book-pool';
import { Network } from '../../constants';
import { DummyDexHelper } from '../../dex-helper/index';
import { testEventSubscriber } from '../../../tests/utils-events';
import { PoolState } from './types';
import { OloBookConfig } from './config';

// Needs HTTP_PROVIDER_1: an RPC with eth_getLogs over the book's history and
// archive eth_call. The state at a block is the book's logs replayed from its
// deployment, checked against `orderWord` and `batchOf` at that block; the
// test applies one block's logs to the state of the block before and
// requires the result to equal the state generated at the block itself.

jest.setTimeout(300 * 1000);

// Mainnet blocks with each kind of book log.
const eventsToTest: Record<string, number[]> = {
  MarketListed: [26577219, 26650545],
  MarketConfigSet: [26579856, 26579858],
  Placed: [26578114, 26651641],
  Modified: [26628053, 26650487],
  Cancelled: [26579389, 26653598],
  Claimed: [26578954, 26643770],
  Take: [26578322, 26644244],
  Ops: [26578337, 26658260],
  BatchUpdated: [26672146, 26675122],
};

describe('OloBook EventPool Mainnet', function () {
  const dexKey = 'OloBook';
  const network = Network.MAINNET;
  const dexHelper = new DummyDexHelper(network);
  const logger = dexHelper.getLogger(dexKey);
  const params = OloBookConfig[dexKey][network];
  let pool: OloBookEventPool;

  beforeEach(() => {
    pool = new OloBookEventPool(dexKey, network, dexHelper, logger, params);
  });

  Object.entries(eventsToTest).forEach(([eventName, blockNumbers]) => {
    describe(eventName, () => {
      blockNumbers.forEach(blockNumber => {
        it(`State after ${blockNumber}`, async () => {
          await testEventSubscriber(
            pool,
            pool.addressesSubscribed,
            (bn: number) => pool.generateState(bn) as Promise<PoolState>,
            blockNumber,
            `${dexKey}_${params.book}`,
            dexHelper.provider,
          );
        });
      });
    });
  });
});
