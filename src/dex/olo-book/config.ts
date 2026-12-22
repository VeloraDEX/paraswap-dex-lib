import { DexParams } from './types';
import { GasModel } from './take-list';
import { DexConfigMap } from '../../types';
import { Network } from '../../constants';

// Addresses: https://docs.limitorder.org ("Supported networks"). The book and
// the router have the same address on every chain. `logsBlockRange` is the
// first eth_getLogs range of the replay; the replay halves it when a provider
// refuses it.
const BOOK = '0xBF6fF6396D192a8e34F986203E745A95CF34b780';
const ROUTER = '0x7d15464853D6c4F3f26cE7282e1E6EE43D0ac21E';
// Flip to Make: the factories of Broker clones and of their FlipStrategies.
const BROKER_FACTORY = '0x65eCb1748277Af5d07047e57e91e46EcDAC27519';
const FLIP_STRATEGY_FACTORY = '0x5D382f9e70479AC362E5D400B7a9c81dB82462D9';
// Open Limit Order's cold-start package (cold-start.ts): the book's state at a
// recent finalized block, so that a cold start replays only the logs after it.
// When it is unavailable or fails a check, the state is replayed from the
// deployment block.
const COLD_START_URL =
  'https://api.limitorder.org/v1/{chainId}/coldstart/latest';

export const OloBookConfig: DexConfigMap<DexParams> = {
  OloBook: {
    [Network.MAINNET]: {
      book: BOOK,
      router: ROUTER,
      startBlock: 26_577_164,
      logsBlockRange: 10_000,
      coldStartUrl: COLD_START_URL,
      brokerFactory: BROKER_FACTORY,
      flipStrategyFactory: FLIP_STRATEGY_FACTORY,
    },
    [Network.BSC]: {
      book: BOOK,
      router: ROUTER,
      startBlock: 137_923_465,
      logsBlockRange: 100_000,
      coldStartUrl: COLD_START_URL,
      brokerFactory: BROKER_FACTORY,
      flipStrategyFactory: FLIP_STRATEGY_FACTORY,
    },
    [Network.BASE]: {
      book: BOOK,
      router: ROUTER,
      startBlock: 67_210_230,
      logsBlockRange: 100_000,
      coldStartUrl: COLD_START_URL,
      brokerFactory: BROKER_FACTORY,
      flipStrategyFactory: FLIP_STRATEGY_FACTORY,
    },
  },
};

// Gas, from the router's benchmarks (limitorder-org/v1-periphery,
// docs/OLO_ROUTER.md, "Gas"): a swap of one order costs about 78.8k, each
// further order about 6.2k; an entry the walk reads without filling it about
// 2.7k. A batch sub-order after the first of its slot costs less (its slot's
// word is read once). A take with pending flips goes through swapRoute, one
// FLIPS hop (about 1.7k more), and pays each flip. Measured on Ethereum
// (eth_estimateGas of swapRoute hops of 1 to 15 flips): the first flip of a
// strategy about 78k (its strategy, clone and their storage read cold), each
// further flip of it about 45-55k. A pair moved out of an older version costs
// about 142k over the take (docs/OLO_ROUTER.md, Gas).
export const GAS: GasModel = {
  SWAP_BASE: 75_000,
  POOL_FILL: 6_200,
  SUB_FILL_FIRST_OF_SLOT: 6_200,
  SUB_FILL_SAME_SLOT: 2_000,
  ENTRY_READ: 2_700,
  ROUTE_EXTRA: 1_700,
  FLIP: { intoResting: 45_000, intoEmpty: 50_000, move: 120_000 },
  FLIP_STRATEGY: 28_000,
};

// Pending flips: the probes each flip may take past a busy position (at most
// 15), the most flips one take runs, and how long before a strategy's seat on
// its clone expires a flip stops counting (a transaction lands after it is
// priced).
export const FLIP_PROBES = 4;
export const MAX_FLIPS = 16;
export const SEAT_EXPIRY_MARGIN_S = 600;

// Orders listed after the last one the quote fills, in case the front ones
// move before the transaction lands. A base-mode take never reads them unless
// it needs them; a quote-mode take reads every entry.
export const BACKUP_ENTRIES = 4;
// An amount is priced only when the take spends all of it but at most this
// many basis points: orders fill in whole lots of 10^q base wei and the book
// pulls only what fills, so the rest of an amount stays with the executor.
export const MAX_UNSPENT_BPS = 1n;
// The most entries one take list names (gas bound).
export const MAX_LIST_ENTRIES = 64;
// How long getTopPoolsForToken keeps a state it built itself (on a service
// without the event subscriber).
export const TOP_POOLS_STATE_TTL_MS = 5 * 60 * 1000;
