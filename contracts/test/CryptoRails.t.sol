// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../src/RailsToken.sol";
import "../src/RailsNFT.sol";
import "../src/ForwarderFactory.sol";
import "../src/DepositForwarder.sol";
import "../src/BatchDisburser.sol";

/// @dev Minimal cheatcode interface (the subset we use) so the suite needs no
///      forge-std and runs fully offline. `vm` is the canonical Foundry cheat addr.
interface Vm {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function deal(address who, uint256 newBalance) external;
    function prank(address sender) external;
}

/// @title CryptoRails contract tests (Foundry, no forge-std).
/// @notice A passing test is one that does not revert; we use `require` as the
///         assertion and low-level calls to assert expected reverts.
contract CryptoRailsTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    // ---- RailsToken: ERC-20 + EIP-2612 permit -------------------------------

    function testTokenTransferAndAllowance() public {
        RailsToken t = new RailsToken("Rails USD", "rUSD", 1_000e18);
        require(t.balanceOf(address(this)) == 1_000e18, "mint to deployer");
        require(t.totalSupply() == 1_000e18, "supply");

        t.transfer(address(0xBEEF), 100e18);
        require(t.balanceOf(address(0xBEEF)) == 100e18, "transfer");
        require(t.balanceOf(address(this)) == 900e18, "remainder");
    }

    function testPermitSetsAllowanceViaSignature() public {
        RailsToken t = new RailsToken("Rails USD", "rUSD", 0);
        uint256 pk = 0xA11CE;
        address ownerA = vm.addr(pk);
        t.mint(ownerA, 50e18);

        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(t.PERMIT_TYPEHASH(), ownerA, address(this), 25e18, t.nonces(ownerA), deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", t.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);

        t.permit(ownerA, address(this), 25e18, deadline, v, r, s);
        require(t.allowance(ownerA, address(this)) == 25e18, "permit allowance");
        require(t.nonces(ownerA) == 1, "nonce bumped");

        // The granted allowance is spendable.
        t.transferFrom(ownerA, address(this), 25e18);
        require(t.balanceOf(address(this)) == 25e18, "pulled via permit");
    }

    function testPermitRejectsReplay() public {
        RailsToken t = new RailsToken("Rails USD", "rUSD", 0);
        uint256 pk = 0xA11CE;
        address ownerA = vm.addr(pk);
        t.mint(ownerA, 50e18);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(t.PERMIT_TYPEHASH(), ownerA, address(this), 25e18, t.nonces(ownerA), deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", t.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        t.permit(ownerA, address(this), 25e18, deadline, v, r, s);

        // Replaying the same signature must fail: the nonce already advanced.
        (bool ok, ) = address(t).call(
            abi.encodeWithSelector(t.permit.selector, ownerA, address(this), 25e18, deadline, v, r, s)
        );
        require(!ok, "permit replay must revert");
    }

    // ---- RailsNFT: ERC-721 --------------------------------------------------

    function testNftMintTransferAndInterfaces() public {
        RailsNFT nft = new RailsNFT("Rails NFT", "rNFT", "ipfs://base/");
        uint256 id = nft.mint(address(this));
        require(nft.ownerOf(id) == address(this), "owner after mint");
        require(nft.balanceOf(address(this)) == 1, "balance");

        nft.transferFrom(address(this), address(0xCAFE), id);
        require(nft.ownerOf(id) == address(0xCAFE), "owner after transfer");

        require(nft.supportsInterface(0x80ac58cd), "ERC721");
        require(nft.supportsInterface(0x5b5e139f), "ERC721Metadata");
        require(nft.supportsInterface(0x01ffc9a7), "ERC165");
        require(!nft.supportsInterface(0xffffffff), "bad iface");
    }

    // ---- DepositForwarder + ForwarderFactory: CREATE2 custody ---------------

    function testForwarderCreate2AndAutoSweep() public {
        address omnibus = address(0x0123456789012345678901234567890123456789);
        ForwarderFactory factory = new ForwarderFactory(omnibus);

        bytes32 salt = keccak256(abi.encodePacked("user-1", uint256(0)));
        address predicted = factory.computeAddress(salt);
        address forwarder = factory.deploy(salt);
        require(forwarder == predicted, "CREATE2 address must match off-chain derivation");

        // A native ETH deposit auto-sweeps to the omnibus on receipt.
        vm.deal(address(this), 5 ether);
        (bool ok, ) = forwarder.call{value: 1 ether}("");
        require(ok, "deposit failed");
        require(omnibus.balance == 1 ether, "ETH not swept to omnibus");
        require(forwarder.balance == 0, "forwarder must not retain funds");
    }

    // ---- BatchDisburser: onlyHotWallet + per-call fat-finger cap -------------

    function testBatchDisburserEnforcesCapAndPays() public {
        BatchDisburser d = new BatchDisburser(address(this), 2 ether); // this = hot wallet
        vm.deal(address(this), 10 ether);

        address[] memory recipients = new address[](1);
        recipients[0] = address(0xFEE1);
        uint256[] memory amounts = new uint256[](1);

        // Over the per-call cap → revert (the on-chain fat-finger fail-safe).
        amounts[0] = 3 ether;
        (bool over, ) = address(d).call{value: 3 ether}(
            abi.encodeWithSelector(d.disburseETH.selector, recipients, amounts)
        );
        require(!over, "over-cap disbursement must revert");

        // Within the cap → pays out.
        amounts[0] = 2 ether;
        (bool ok, ) = address(d).call{value: 2 ether}(
            abi.encodeWithSelector(d.disburseETH.selector, recipients, amounts)
        );
        require(ok, "within-cap disbursement should succeed");
        require(address(0xFEE1).balance == 2 ether, "recipient not paid");
    }

    function testBatchDisburserRejectsNonHotWallet() public {
        BatchDisburser d = new BatchDisburser(address(0xDEAD), 2 ether); // hot wallet != this
        vm.deal(address(this), 1 ether);
        address[] memory recipients = new address[](1);
        recipients[0] = address(0xFEE1);
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 1 ether;
        (bool ok, ) = address(d).call{value: 1 ether}(
            abi.encodeWithSelector(d.disburseETH.selector, recipients, amounts)
        );
        require(!ok, "non-hot-wallet caller must revert");
    }
}
