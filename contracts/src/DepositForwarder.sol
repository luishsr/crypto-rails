// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20Min {
    function transfer(address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

interface IForwarderFactory {
    function omnibus() external view returns (address);
}

/// @title DepositForwarder — the on-chain half of the deposit-address custody pattern.
/// @notice A per-user, minimal contract deployed at a CREATE2-deterministic address.
///         Each user is shown a unique deposit address (this contract's address);
///         anything sent here is AUTO-SWEPT to the platform's omnibus hot wallet, so
///         user funds never sit in a standalone per-user balance that must be tracked
///         and defended individually.
/// @dev    Pairs with `ForwarderFactory`. The factory holds the omnibus address, so
///         this contract takes NO constructor args → its init code (and therefore its
///         CREATE2 address) is constant given only the salt. That is what lets the
///         wallet service derive the deposit address OFF-CHAIN before any deploy,
///         mirroring xpub/BIP-32 address derivation in the UTXO/EVM wallet service.
contract DepositForwarder {
    /// @notice The factory that deployed this forwarder; the source of the omnibus addr.
    address public immutable factory;

    /// @param token address(0) denotes native ETH.
    event Forwarded(address indexed token, uint256 amount);

    constructor() {
        factory = msg.sender;
    }

    /// @notice The omnibus hot wallet every sweep flows to.
    function destination() public view returns (address) {
        return IForwarderFactory(factory).omnibus();
    }

    /// @notice Native ETH deposits trigger an immediate sweep on receipt.
    /// @dev    Threat model: funds rest in this contract only for the duration of one
    ///         transaction. There is no admin key and no way to redirect the sweep —
    ///         destination is read live from the immutable factory. Even if this
    ///         contract address leaks, an attacker cannot extract value: any ETH they
    ///         send is swept straight to the omnibus.
    receive() external payable {
        _flushETH();
    }

    /// @notice Sweep any ETH sitting here (e.g. from a pre-deploy deposit) to omnibus.
    function flushETH() external {
        _flushETH();
    }

    /// @notice Sweep an ERC-20 balance to omnibus. Called by the orchestrator after
    ///         the indexer observes a token transfer into this deposit address.
    function flushToken(address token) external {
        uint256 bal = IERC20Min(token).balanceOf(address(this));
        if (bal == 0) return;
        require(IERC20Min(token).transfer(destination(), bal), "DepositForwarder: token sweep failed");
        emit Forwarded(token, bal);
    }

    function _flushETH() internal {
        uint256 bal = address(this).balance;
        if (bal == 0) return;
        (bool ok, ) = destination().call{value: bal}("");
        require(ok, "DepositForwarder: ETH sweep failed");
        emit Forwarded(address(0), bal);
    }
}
