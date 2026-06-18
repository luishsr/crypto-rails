// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./DepositForwarder.sol";

/// @title ForwarderFactory — derives + deploys per-user deposit forwarders (CREATE2).
/// @notice The on-chain counterpart to the wallet service's address derivation. The
///         wallet service computes a `salt` for each (user, index) — conceptually
///         `keccak256(userId, derivationIndex)`, the EVM analogue of deriving the
///         next address from an xpub — and `computeAddress(salt)` yields the exact
///         deposit address WITHOUT deploying anything. The contract is deployed lazily
///         (first deposit / first sweep), which keeps gas off the cold path.
/// @dev    CREATE2 address = keccak256(0xff, factory, salt, keccak256(initCode))[12:].
///         Because `DepositForwarder` has no constructor args, its init code is
///         constant, so the address is a pure function of `salt` — deterministic and
///         reproducible off-chain by the wallet service.
contract ForwarderFactory {
    /// @notice The omnibus hot wallet that every forwarder sweeps into (immutable).
    address public immutable omnibus;
    /// @notice Operational owner (can rotate via a new factory; omnibus itself is fixed).
    address public owner;

    event ForwarderDeployed(bytes32 indexed salt, address forwarder);

    constructor(address _omnibus) {
        require(_omnibus != address(0), "ForwarderFactory: zero omnibus");
        omnibus = _omnibus;
        owner = msg.sender;
    }

    /// @notice Deploy the forwarder for `salt`. Idempotent in effect: re-deploying the
    ///         same salt reverts (CREATE2 collision), so the deposit address is stable.
    function deploy(bytes32 salt) external returns (address forwarder) {
        forwarder = address(new DepositForwarder{salt: salt}());
        emit ForwarderDeployed(salt, forwarder);
    }

    /// @notice Predict the forwarder address for `salt` without deploying. This is the
    ///         value the wallet service hands the user as their deposit address.
    function computeAddress(bytes32 salt) external view returns (address predicted) {
        bytes32 initCodeHash = keccak256(type(DepositForwarder).creationCode);
        bytes32 data = keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initCodeHash));
        predicted = address(uint160(uint256(data)));
    }
}
