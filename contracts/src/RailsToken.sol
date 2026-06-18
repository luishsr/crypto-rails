// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title RailsToken — the platform reference stablecoin / test token (ERC-20 + EIP-2612).
/// @notice A clean, fully-commented ERC-20 used as Crypto Rails' on-chain reference
///         asset for deposits, withdrawals and settlement demos. It adds EIP-2612
///         `permit` so a user can approve a spender with a signature (gasless
///         approval) — the orchestrator can then pull funds in a single tx.
/// @dev    IN PRODUCTION use the audited OpenZeppelin `ERC20` + `ERC20Permit`. This
///         is implemented inline (no imports) to be self-contained and to make every
///         line of the standard explicit for review.
contract RailsToken {
    // ---- ERC-20 metadata ----------------------------------------------------
    string public name;
    string public symbol;
    uint8 public constant decimals = 18; // 18 like ETH/most ERC-20s; minor units = wei-scale

    // ---- ERC-20 state -------------------------------------------------------
    uint256 public totalSupply;
    /// @notice owner => balance (minor units).
    mapping(address => uint256) public balanceOf;
    /// @notice owner => spender => remaining allowance.
    mapping(address => mapping(address => uint256)) public allowance;

    // ---- Access control (demo mint) ----------------------------------------
    address public owner;

    // ---- EIP-2612 permit ----------------------------------------------------
    /// @notice Per-owner monotonically increasing nonce; prevents permit replay.
    mapping(address => uint256) public nonces;
    /// keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)")
    bytes32 public constant PERMIT_TYPEHASH =
        0x6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9;
    bytes32 private immutable _HASHED_NAME;
    bytes32 private immutable _HASHED_VERSION;
    uint256 private immutable _CACHED_CHAIN_ID;
    bytes32 private immutable _CACHED_DOMAIN_SEPARATOR;

    // ---- Events (the ERC-20 interface IS these two events) ------------------
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory _name, string memory _symbol, uint256 initialSupply) {
        name = _name;
        symbol = _symbol;
        owner = msg.sender;

        _HASHED_NAME = keccak256(bytes(_name));
        _HASHED_VERSION = keccak256(bytes("1"));
        _CACHED_CHAIN_ID = block.chainid;
        _CACHED_DOMAIN_SEPARATOR = _buildDomainSeparator();

        if (initialSupply > 0) _mint(msg.sender, initialSupply);
    }

    // ---- ERC-20 core --------------------------------------------------------

    /// @notice Move `value` tokens from the caller to `to`.
    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    /// @notice Set `spender`'s allowance over the caller's tokens to `value`.
    /// @dev    The classic ERC-20 approve race exists; prefer `permit` or
    ///         increase/decrease patterns in real integrations.
    function approve(address spender, uint256 value) external returns (bool) {
        _approve(msg.sender, spender, value);
        return true;
    }

    /// @notice Move `value` from `from` to `to`, spending the caller's allowance.
    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        // type(uint256).max is treated as an infinite allowance (gas-saving convention).
        if (allowed != type(uint256).max) {
            require(allowed >= value, "RailsToken: insufficient allowance");
            unchecked {
                _approve(from, msg.sender, allowed - value);
            }
        }
        _transfer(from, to, value);
        return true;
    }

    // ---- EIP-2612: approve via signature ------------------------------------

    /// @notice Set an allowance using an off-chain EIP-712 signature from `owner_`.
    /// @dev    Lets a relayer/orchestrator submit the approval, so the token holder
    ///         pays no gas. The signature is bound to (owner, spender, value, nonce,
    ///         deadline) and to THIS chain + contract via the domain separator.
    function permit(
        address owner_,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        require(block.timestamp <= deadline, "RailsToken: permit expired");

        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner_, spender, value, nonces[owner_]++, deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));

        address recovered = ecrecover(digest, v, r, s);
        require(recovered != address(0) && recovered == owner_, "RailsToken: invalid signature");

        _approve(owner_, spender, value);
    }

    /// @notice The active EIP-712 domain separator (recomputed on a fork/chain split).
    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        if (block.chainid == _CACHED_CHAIN_ID) return _CACHED_DOMAIN_SEPARATOR;
        return _buildDomainSeparator();
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                _HASHED_NAME,
                _HASHED_VERSION,
                block.chainid,
                address(this)
            )
        );
    }

    // ---- Supply management (demo faucet / treasury) -------------------------

    /// @notice Mint new supply. Restricted to the deployer for the reference token;
    ///         a real stablecoin gates this behind a minter role + reserve attestation.
    function mint(address to, uint256 value) external {
        require(msg.sender == owner, "RailsToken: not owner");
        _mint(to, value);
    }

    /// @notice Burn the caller's tokens (e.g. redemption).
    function burn(uint256 value) external {
        _burn(msg.sender, value);
    }

    // ---- Internal -----------------------------------------------------------

    function _transfer(address from, address to, uint256 value) internal {
        require(to != address(0), "RailsToken: transfer to zero");
        uint256 bal = balanceOf[from];
        require(bal >= value, "RailsToken: insufficient balance");
        unchecked {
            balanceOf[from] = bal - value; // checked above
            balanceOf[to] += value; // cannot overflow: sum bounded by totalSupply
        }
        emit Transfer(from, to, value);
    }

    function _approve(address owner_, address spender, uint256 value) internal {
        allowance[owner_][spender] = value;
        emit Approval(owner_, spender, value);
    }

    function _mint(address to, uint256 value) internal {
        require(to != address(0), "RailsToken: mint to zero");
        totalSupply += value;
        unchecked {
            balanceOf[to] += value; // bounded by totalSupply which we just checked-increment
        }
        emit Transfer(address(0), to, value);
    }

    function _burn(address from, uint256 value) internal {
        uint256 bal = balanceOf[from];
        require(bal >= value, "RailsToken: burn exceeds balance");
        unchecked {
            balanceOf[from] = bal - value;
            totalSupply -= value;
        }
        emit Transfer(from, address(0), value);
    }
}
