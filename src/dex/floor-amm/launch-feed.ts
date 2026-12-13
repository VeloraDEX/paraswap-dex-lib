// The factory subscriber: the FloorAmm proxy's `LaunchCreated` and `QuoteWritten` logs reach the dex through it. dex-lib's
// block manager delivers a subscribed address's logs in order; a launch created after startup is added as its log arrives,
// a launch whose quote is listed later is added when the quote is written. State: none (the pools hold the launches).

import type { BlockHeader, Log, Logger } from '../../types';
import { StatefulEventSubscriber } from '../../stateful-event-subscriber';
import { TOPIC, topicAddress } from './abi';
import type { IDexHelper } from '../../dex-helper/idex-helper';
import type { FloorAmm } from './floor-amm';

type Feed = Record<string, never>;

export class FloorAmmLaunchFeed extends StatefulEventSubscriber<Feed> {
  private readonly dex: FloorAmm;

  constructor(
    dex: FloorAmm,
    dexKey: string,
    dexHelper: IDexHelper,
    logger: Logger,
  ) {
    super(dexKey, `${dex.params.floorAmm}_launches`, dexHelper, logger);
    this.dex = dex;
    this.addressesSubscribed = [dex.params.floorAmm];
  }

  generateState(): Feed {
    return {};
  }

  protected async processLog(
    state: Feed,
    log: Readonly<Log>,
    _blockHeader: Readonly<BlockHeader>,
  ): Promise<Feed | null> {
    if (log.address.toLowerCase() !== this.dex.params.floorAmm.toLowerCase())
      return null;
    if (log.topics[0] === TOPIC.LaunchCreated)
      await this.dex.onLaunchCreated({ ...log, topics: [...log.topics] });
    else if (log.topics[0] === TOPIC.QuoteWritten && log.topics.length >= 2)
      await this.dex.onQuoteWritten(
        topicAddress(log.topics[1]),
        log.blockNumber,
      );
    return state;
  }
}
