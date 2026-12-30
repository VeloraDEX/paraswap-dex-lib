import { BytesLike, hexlify, keccak256 } from 'ethers/lib/utils';
import { MultiResult } from '../../lib/multi-wrapper';
import { extractSuccessAndValue } from '../../lib/decoders';
import { LEVEL_INDEX_OFFSET } from './levels';

// ExposedStorage.sload(): the selector followed by raw slots, answered with
// the raw words
const SLOAD_SELECTOR = '0x380eb4e0';

const LEVELS_OFFSET =
  0xb82294549807ef52c6f5b5760b8d737ceb017955058f25534976edb072b412efn;

const SIZE_MASK = (1n << 112n) - 1n;

const word = (value: bigint) =>
  BigInt.asUintN(256, value).toString(16).padStart(64, '0');

export function bookId(token0: string, token1: string): bigint {
  return BigInt(keccak256(`0x${word(BigInt(token0))}${word(BigInt(token1))}`));
}

// The head of a level is followed by the size queued behind its head cohort.
export function levelHeadSlot(
  id: bigint,
  isToken1: boolean,
  level: number,
): bigint {
  return BigInt.asUintN(
    256,
    id +
      LEVELS_OFFSET +
      (isToken1 ? 1n << 25n : 0n) +
      (BigInt(level + LEVEL_INDEX_OFFSET) << 1n),
  );
}

export function encodeLevelDepthsCall(
  id: bigint,
  isToken1: boolean,
  levels: number[],
): string {
  let callData = SLOAD_SELECTOR;
  for (const level of levels) {
    const head = levelHeadSlot(id, isToken1, level);
    callData += word(head) + word(head + 1n);
  }
  return callData;
}

// Fillable depth of each level: what is left of the head cohort plus what is
// queued behind it.
export function decodeLevelDepths(
  result: MultiResult<BytesLike> | BytesLike,
): bigint[] {
  const [isSuccess, returnData] = extractSuccessAndValue(result);
  const hex = hexlify(returnData).slice(2);

  if (!isSuccess || hex.length % 128 !== 0) {
    throw new Error(`Failed to decode level depths: ${hex}`);
  }

  const depths: bigint[] = [];
  for (let i = 0; i < hex.length; i += 128) {
    const head = BigInt(`0x${hex.slice(i, i + 64)}`);
    const queued = BigInt(`0x${hex.slice(i + 64, i + 128)}`);
    depths.push((head & SIZE_MASK) + queued);
  }
  return depths;
}
