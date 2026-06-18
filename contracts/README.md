# Crypto Rails — contracts

The on-chain half of the platform: a reference token + NFT (to demonstrate ERC-20 /
ERC-721 literacy) and the two custody primitives that pair with the off-chain
services — the **deposit-address forwarder pattern** and **batched disbursement**.

> All contracts are implemented **inline, without external imports** (no
> OpenZeppelin download) so the repo is self-contained and every line of each
> standard is explicit for review. **In production, use the audited OpenZeppelin
> implementations** (`ERC20`/`ERC20Permit`, `ERC721`, `Create2`, `ReentrancyGuard`,
> `SafeERC20`). Each file says so at the top.

Compiler: **solc 0.8.35** (`pragma ^0.8.20`).

## Contracts

| File | What it is |
|---|---|
| `src/RailsToken.sol` | Clean ERC-20 + EIP-2612 `permit` (gasless approval). The platform's reference stablecoin / test token. |
| `src/RailsNFT.sol` | Minimal ERC-721 with metadata, safe transfer (receiver check) and ERC-165. |
| `src/DepositForwarder.sol` | Per-user, CREATE2-deterministic forwarder that auto-sweeps incoming ETH/ERC-20 to the omnibus hot wallet. |
| `src/ForwarderFactory.sol` | Derives (off-chain-reproducibly) and deploys forwarders via CREATE2. |
| `src/BatchDisburser.sol` | Multicall-style batched withdrawals with `onlyHotWallet` + a per-call fat-finger cap. |

## The deposit-address custody pattern

Each user is given a **unique deposit address** which is the CREATE2 address of a
`DepositForwarder`. The wallet service computes that address **off-chain** before
anything is deployed (the EVM analogue of deriving the next address from an xpub),
shows it to the user, and only deploys the forwarder lazily. Anything sent to the
address is **auto-swept to the omnibus hot wallet**, so the platform holds one
pooled balance instead of N independently-defended per-user balances.

```mermaid
sequenceDiagram
  participant WS as wallet service (off-chain)
  participant U as User
  participant FF as ForwarderFactory
  participant DF as DepositForwarder (CREATE2)
  participant OM as Omnibus hot wallet
  participant IDX as chain-indexer

  WS->>FF: computeAddress(salt = H(userId, index))
  FF-->>WS: deterministic deposit address
  WS-->>U: "send funds here"
  U->>DF: send ETH / ERC-20
  Note over DF: deployed lazily (deploy(salt)) if not yet on chain
  DF->>OM: auto-sweep (receive() for ETH, flushToken() for ERC-20)
  IDX->>IDX: observe transfer → emit chain.deposit.detected
```

Why CREATE2: the address is a pure function of `(factory, salt, initCode)`. Because
`DepositForwarder` takes **no constructor arguments**, its init code is constant, so
the address depends only on `salt` — letting the wallet service derive and display
the address with zero on-chain state. `computeAddress(salt) == deploy(salt)` is
asserted in the test suite.

## Batched disbursement

`BatchDisburser` mirrors the orchestrator's outbound batching: many user payouts in
one transaction (one nonce, amortised cost). Two guard rails are enforced **on
chain**, independent of the off-chain signer:

- `onlyHotWallet` — only the platform hot wallet may disburse.
- `perCallCap` — a hard ceiling per individual payout, set at deploy time. This is
  the **on-chain mirror of the signing-service fat-finger guard**: even if every
  off-chain control were bypassed, no single recipient can be overpaid beyond the
  cap baked into the bytecode.

## Security notes

- **No imports / inline standards** — for self-containment and reviewability only;
  ship audited libraries in production.
- **RailsToken**: EIP-2612 binds each signature to `(owner, spender, value, nonce,
  deadline)` and to this chain+contract via the EIP-712 domain separator (recomputed
  on a fork to prevent cross-chain replay); the per-owner `nonce` blocks signature
  replay (tested). `mint` is owner-gated for the demo faucet; a real stablecoin gates
  minting behind a minter role + reserve attestation.
- **RailsNFT**: `safeTransferFrom` checks `onERC721Received` so an NFT can't be
  stranded in a non-aware contract; approvals are cleared on every transfer.
- **DepositForwarder**: no admin key and no way to redirect the sweep — the
  destination is read live from the immutable factory. Funds rest in the forwarder
  for at most one transaction; leaking the address grants an attacker nothing.
- **BatchDisburser**: the ETH loop is reentrancy-safe because re-entry fails
  `onlyHotWallet`; the ETH path requires `sum(amounts) == msg.value` so no dust is
  stranded. In production add `ReentrancyGuard` + `SafeERC20` for non-standard tokens.

## Build & test

```bash
# Compile (the canonical check):
solc --bin --abi --optimize -o build/ --overwrite src/*.sol

# Tests (Foundry, no forge-std, fully offline — pins the system solc):
forge test --use $(which solc) --offline
```

The test suite (`test/CryptoRails.t.sol`, 7 tests) covers ERC-20 transfer/allowance,
EIP-2612 permit + replay rejection, ERC-721 mint/transfer/interface support, the
CREATE2 address match + auto-sweep, and the disburser's per-call cap + `onlyHotWallet`.
