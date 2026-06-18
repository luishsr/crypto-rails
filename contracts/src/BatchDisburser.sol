// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20T {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title BatchDisburser — batched withdrawals with an on-chain fat-finger fail-safe.
/// @notice Matches the orchestrator's withdrawal BATCHING: many user payouts are
///         settled in one transaction (one nonce, amortised base cost) instead of one
///         tx per user. Two guard rails are enforced ON CHAIN, independent of the
///         off-chain signer:
///           1. `onlyHotWallet` — only the platform's hot wallet can disburse.
///           2. `perCallCap`    — a hard ceiling per individual payout. This is the
///              on-chain mirror of the signing-service fat-finger guard: even if the
///              off-chain controls are bypassed, no single recipient can be sent more
///              than the cap baked into the contract at deploy time.
/// @dev    IN PRODUCTION, pair with OpenZeppelin `ReentrancyGuard`/`SafeERC20`. The
///         ETH loop is reentrancy-safe here because re-entry would fail `onlyHotWallet`.
contract BatchDisburser {
    address public immutable hotWallet;
    uint256 public immutable perCallCap;

    /// @param token address(0) denotes native ETH.
    event Disbursed(address indexed token, uint256 count, uint256 total);

    modifier onlyHotWallet() {
        require(msg.sender == hotWallet, "BatchDisburser: not hot wallet");
        _;
    }

    constructor(address _hotWallet, uint256 _perCallCap) {
        require(_hotWallet != address(0), "BatchDisburser: zero hot wallet");
        require(_perCallCap > 0, "BatchDisburser: zero cap");
        hotWallet = _hotWallet;
        perCallCap = _perCallCap;
    }

    /// @notice Disburse native ETH to `recipients[i]` of `amounts[i]`. The sum MUST
    ///         equal the ETH sent, so dust can't be left stranded in the contract.
    function disburseETH(address[] calldata recipients, uint256[] calldata amounts)
        external
        payable
        onlyHotWallet
    {
        require(recipients.length == amounts.length, "BatchDisburser: length mismatch");
        uint256 total;
        for (uint256 i; i < recipients.length; i++) {
            uint256 amt = amounts[i];
            require(amt <= perCallCap, "BatchDisburser: per-call cap exceeded");
            require(recipients[i] != address(0), "BatchDisburser: zero recipient");
            total += amt;
            (bool ok, ) = recipients[i].call{value: amt}("");
            require(ok, "BatchDisburser: ETH send failed");
        }
        require(total == msg.value, "BatchDisburser: value mismatch");
        emit Disbursed(address(0), recipients.length, total);
    }

    /// @notice Disburse an ERC-20 by pulling from the hot wallet (which must have
    ///         approved this contract). One approval, many payouts.
    function disburseToken(address token, address[] calldata recipients, uint256[] calldata amounts)
        external
        onlyHotWallet
    {
        require(recipients.length == amounts.length, "BatchDisburser: length mismatch");
        uint256 total;
        for (uint256 i; i < recipients.length; i++) {
            uint256 amt = amounts[i];
            require(amt <= perCallCap, "BatchDisburser: per-call cap exceeded");
            require(recipients[i] != address(0), "BatchDisburser: zero recipient");
            require(
                IERC20T(token).transferFrom(hotWallet, recipients[i], amt),
                "BatchDisburser: token send failed"
            );
            total += amt;
        }
        emit Disbursed(token, recipients.length, total);
    }
}
