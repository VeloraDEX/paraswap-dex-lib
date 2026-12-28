# Zero-seed launch pools

Ekubo's zero-seed launch extension
`0x517621Ea1bf51F31826819b118fa4dfEb4D198D2` is deployed at the same address,
on the same Core `0x00000000000014aA86C5d3c41765bb24e11bd701`, on every chain
where Ekubo v3 runs. Launch pools are recognized by that extension address
alone, so they are priced on every network this integration is configured for
(currently Ethereum and Arbitrum) without a chain-specific switch. The source
and frozen vectors are
[evm-contracts at 1d74ed414a5a91100440b128ef07fbe15acf37a5](https://github.com/EkuboProtocol/evm-contracts/tree/1d74ed414a5a91100440b128ef07fbe15acf37a5).

## Pricing

The pool manager discovers launches through Core pool initializations and the
subgraph's extension filter. Before pricing it reads `getLaunch(poolId)`, Core
state/ticks, and the block header at the requested block, then verifies the hash
again. Quotes never use wall-clock time. Exact input charges a rounded-up fee on
actual output; exact output grosses up actual input. Fees use the calculated
asset. Price movement is bounded by the installed position; skip-ahead is 1.
Partial fills exclude the pool through the existing adapter check. Core's
compact-price rounding is enabled for launch quotes only.

## Execution

The extension accepts swaps only through `Core.forward`. Launch hops are sent
to Ekubo's Yul router `0x03c8B90854b90AA22448b11e885F692972DA441C` (deployed
at that address on every Ekubo chain), which forwards a single-hop route to the
extension. Exact-input routes let Augustus insert the input amount; exact-output
routes keep the encoded output. Partial fills revert, so an execution either
matches the full-fill quote or leaves balances untouched. Augustus enforces the
minimum output or maximum input.

Launches quoted in native ETH are not priced yet. The Yul router rejects call
data with trailing bytes, and Augustus's executors append the native
placeholder address to call data that does not contain it, which is always the
case for native ETH (the zero address in Ekubo). Exact-input buys through
Executor01 succeed, but exact-output and split or multi-hop routes would revert,
so these pools are skipped until execution supports them.

## Tests

- `pools/zero-seed-launch.test.ts`: twelve sequential frozen trades, five
  fee-curve digests, both orders, 18/18 and 18/6 decimals, high fees, overflow
  and exhaustion.
- `zero-seed-launch-state.test.ts`: tuple decoding, bytes32 pool IDs, block
  pinning, reorg and absent-launch failures, discovery on several chains.
- `yul-router.test.ts`: route layout and the amount-insertion positions.
- `ekubo-v3-zero-seed-launch-fork.test.ts` (needs `EKUBO_V3_FORK_RPC_URL`, an
  anvil fork of Ethereum or Arbitrum after the extension's deployment block):
  creates launches through the deployed periphery and executes them through
  Augustus v6. Executed amounts, fees and balance changes equal the adapter's
  quotes and the frozen vectors for both token orders and 18/18 and 18/6
  decimals, after fee decay, at 99% and maximum fees, with an inserted amount,
  and partial fills revert. Native-quote vectors are executed directly against
  the router. Arbitrum forks need `anvil --hardfork osaka`.

The 1,900,000 gas estimate is a conservative bound; a single launch hop
executed through Augustus used about 160,000 to 240,000 gas on the forks.
