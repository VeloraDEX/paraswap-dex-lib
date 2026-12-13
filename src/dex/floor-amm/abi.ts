// FloorAmmV2's ABI as the dex reads it: the trade entry points, the launch lookups and the book views (`launchBook`,
// `launchFeeCurve`). The words are `evm/sigs.ts` (printed from the program's interface); `evm/abi-coder.ts` codes them.

import {
  bytesToHex,
  decodeAbi,
  encodeCall,
  eventTopic,
  hexToBytes,
} from './evm/abi-coder';
import type { AbiValue } from './evm/abi-coder';
import { EV } from './evm/sigs';

export {
  EV,
  FN,
  LAUNCH_CREATED_DATA,
  LAUNCH_CREATED_LISTED,
  OUT,
} from './evm/sigs';

/** No expiry: the router enforces its own deadline. */
export const NO_DEADLINE = (1n << 256n) - 1n;

export const TOPIC = {
  LaunchCreated: eventTopic(EV.LaunchCreated),
  /** The quote registry's `QuoteWritten(token indexed, enabled, createFee, usdCentsX64)`: a quote listed after a launch was
   * created makes that launch routable. */
  QuoteWritten: eventTopic(EV.QuoteWritten),
};

export const calldata = (sig: string, values: readonly AbiValue[]): string =>
  bytesToHex(encodeCall(sig, values));
export const decode = (types: readonly string[], hex: string): AbiValue[] =>
  decodeAbi(types, hexToBytes(hex));
export const topicUint = (t: string): bigint => BigInt(t);
export const topicAddress = (t: string): string =>
  `0x${t.slice(-40)}`.toLowerCase();
