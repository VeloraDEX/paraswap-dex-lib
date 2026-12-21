/* eslint-disable no-console */
import dotenv from 'dotenv';
dotenv.config();

import { testEventSubscriber } from '../../../tests/utils-events';
import { Network } from '../../constants';
import { DummyDexHelper } from '../../dex-helper/index';
import { DEX_KEY, EKUBO_LIMIT_ORDERS_CONFIG } from './config';
import { EkuboLimitOrdersBooks } from './ekubo-limit-orders-books';

jest.setTimeout(300 * 1000);

// The first order of the Ethereum book of ETH and USDC. The state the logs
// of each block lead to is compared with the state read from storage.
const blocks: Record<string, number> = {
  'an order is placed': 26673776,
  'a part of it is taken': 26674533,
  'the rest of it is withdrawn': 26674817,
};

describe('EkuboLimitOrders events, Ethereum', () => {
  const network = Network.MAINNET;
  const dexHelper = new DummyDexHelper(network);
  const logger = dexHelper.getLogger(DEX_KEY);

  Object.entries(blocks).forEach(([event, blockNumber]) => {
    it(`follows block ${blockNumber}, where ${event}`, async () => {
      const books = new EkuboLimitOrdersBooks(
        DEX_KEY,
        network,
        dexHelper,
        logger,
        EKUBO_LIMIT_ORDERS_CONFIG[DEX_KEY][network],
      );

      await testEventSubscriber(
        books,
        books.addressesSubscribed,
        (block: number) => books.generateState(block),
        blockNumber,
        `${DEX_KEY}_${network}_books`,
        dexHelper.provider,
      );
    });
  });
});
