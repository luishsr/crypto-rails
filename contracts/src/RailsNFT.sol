// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Minimal ERC-721 receiver interface — a safe transfer to a contract MUST
///      check the recipient implements this, else the NFT could be permanently stuck.
interface IERC721Receiver {
    function onERC721Received(address operator, address from, uint256 tokenId, bytes calldata data)
        external
        returns (bytes4);
}

/// @title RailsNFT — a minimal, fully-commented ERC-721 reference implementation.
/// @notice Proves ERC-721 literacy (ownership, approvals, safe transfer, metadata,
///         ERC-165) for the showcase. Not used in the custody flow itself, but the
///         platform may custody/settle NFTs, so the standard is implemented here.
/// @dev    IN PRODUCTION use the audited OpenZeppelin `ERC721`. Inline + no imports
///         so every requirement of the standard is explicit.
contract RailsNFT {
    string public name;
    string public symbol;
    string private _baseTokenURI;

    // ---- Core ERC-721 ledgers ----------------------------------------------
    mapping(uint256 => address) private _ownerOf; // tokenId => owner
    mapping(address => uint256) private _balanceOf; // owner => count
    mapping(uint256 => address) private _tokenApprovals; // tokenId => approved spender
    mapping(address => mapping(address => bool)) private _operatorApprovals; // owner => operator => all

    address public owner; // mint authority for the demo
    uint256 public nextTokenId;

    // ---- Events (part of the ERC-721 interface) -----------------------------
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId);
    event ApprovalForAll(address indexed owner, address indexed operator, bool approved);

    constructor(string memory _name, string memory _symbol, string memory baseURI) {
        name = _name;
        symbol = _symbol;
        _baseTokenURI = baseURI;
        owner = msg.sender;
    }

    // ---- ERC-165 ------------------------------------------------------------

    /// @notice Advertise support for ERC-165 and ERC-721 (+ metadata extension).
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return
            interfaceId == 0x01ffc9a7 || // ERC-165
            interfaceId == 0x80ac58cd || // ERC-721
            interfaceId == 0x5b5e139f;   // ERC-721 Metadata
    }

    // ---- Views --------------------------------------------------------------

    function ownerOf(uint256 tokenId) public view returns (address) {
        address o = _ownerOf[tokenId];
        require(o != address(0), "RailsNFT: nonexistent token");
        return o;
    }

    function balanceOf(address who) external view returns (uint256) {
        require(who != address(0), "RailsNFT: zero address");
        return _balanceOf[who];
    }

    function getApproved(uint256 tokenId) public view returns (address) {
        require(_ownerOf[tokenId] != address(0), "RailsNFT: nonexistent token");
        return _tokenApprovals[tokenId];
    }

    function isApprovedForAll(address ownerAddr, address operator) public view returns (bool) {
        return _operatorApprovals[ownerAddr][operator];
    }

    /// @notice Metadata URI; here `baseURI + tokenId`.
    function tokenURI(uint256 tokenId) external view returns (string memory) {
        require(_ownerOf[tokenId] != address(0), "RailsNFT: nonexistent token");
        return string(abi.encodePacked(_baseTokenURI, _toString(tokenId)));
    }

    // ---- Approvals ----------------------------------------------------------

    function approve(address to, uint256 tokenId) external {
        address o = ownerOf(tokenId);
        require(msg.sender == o || isApprovedForAll(o, msg.sender), "RailsNFT: not authorized");
        _tokenApprovals[tokenId] = to;
        emit Approval(o, to, tokenId);
    }

    function setApprovalForAll(address operator, bool approved) external {
        _operatorApprovals[msg.sender][operator] = approved;
        emit ApprovalForAll(msg.sender, operator, approved);
    }

    // ---- Transfers ----------------------------------------------------------

    function transferFrom(address from, address to, uint256 tokenId) public {
        require(_isApprovedOrOwner(msg.sender, tokenId), "RailsNFT: not owner nor approved");
        _transfer(from, to, tokenId);
    }

    function safeTransferFrom(address from, address to, uint256 tokenId) external {
        safeTransferFrom(from, to, tokenId, "");
    }

    /// @notice Transfer that verifies a contract recipient can handle ERC-721s.
    function safeTransferFrom(address from, address to, uint256 tokenId, bytes memory data) public {
        transferFrom(from, to, tokenId);
        _checkOnERC721Received(from, to, tokenId, data);
    }

    // ---- Minting (demo) -----------------------------------------------------

    function mint(address to) external returns (uint256 tokenId) {
        require(msg.sender == owner, "RailsNFT: not owner");
        tokenId = nextTokenId++;
        _mint(to, tokenId);
    }

    // ---- Internal -----------------------------------------------------------

    function _isApprovedOrOwner(address spender, uint256 tokenId) internal view returns (bool) {
        address o = ownerOf(tokenId);
        return spender == o || _tokenApprovals[tokenId] == spender || isApprovedForAll(o, spender);
    }

    function _transfer(address from, address to, uint256 tokenId) internal {
        require(ownerOf(tokenId) == from, "RailsNFT: from != owner");
        require(to != address(0), "RailsNFT: transfer to zero");

        delete _tokenApprovals[tokenId]; // clear per-token approval on transfer
        unchecked {
            _balanceOf[from] -= 1;
            _balanceOf[to] += 1;
        }
        _ownerOf[tokenId] = to;
        emit Transfer(from, to, tokenId);
    }

    function _mint(address to, uint256 tokenId) internal {
        require(to != address(0), "RailsNFT: mint to zero");
        require(_ownerOf[tokenId] == address(0), "RailsNFT: already minted");
        unchecked {
            _balanceOf[to] += 1;
        }
        _ownerOf[tokenId] = to;
        emit Transfer(address(0), to, tokenId);
    }

    function _checkOnERC721Received(address from, address to, uint256 tokenId, bytes memory data) internal {
        if (to.code.length == 0) return; // EOA recipient: nothing to check
        try IERC721Receiver(to).onERC721Received(msg.sender, from, tokenId, data) returns (bytes4 retval) {
            require(retval == IERC721Receiver.onERC721Received.selector, "RailsNFT: unsafe recipient");
        } catch {
            revert("RailsNFT: recipient rejected");
        }
    }

    /// @dev Minimal uint -> decimal string (used only for tokenURI).
    function _toString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            digits -= 1;
            buffer[digits] = bytes1(uint8(48 + uint256(value % 10)));
            value /= 10;
        }
        return string(buffer);
    }
}
