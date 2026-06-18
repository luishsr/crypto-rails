import { createHmac } from "node:crypto";

/**
 * Address derivation.
 *
 * In production this service holds ONLY extended PUBLIC keys (xpub) per chain
 * account, and derives per-user receive addresses with BIP32/BIP44 non-hardened
 * child derivation (e.g. `@scure/bip32`): `m/44'/60'/0'/0/index` for EVM,
 * `m/84'/0'/0'/0/index` for native-segwit BTC. Crucially, deriving a *receive*
 * address needs no private key — so this service never touches secrets. Signing
 * lives behind signing-service (MPC/HSM). See docs/architecture/08-security-wallets.md.
 *
 * To keep the showcase dependency-free (no secp256k1 point math available
 * offline) we substitute a DETERMINISTIC stand-in: an HMAC over (xpub, path)
 * that is stable, collision-resistant for demo scale, and clearly NOT a real
 * EC public key. The interface, derivation paths, and address->user mapping are
 * exactly what the real implementation exposes — only the curve math is stubbed.
 */

export type ChainFamily = "evm" | "utxo";

export interface ChainConfig {
  chain: string;
  family: ChainFamily;
  /** BIP44 coin type (60=ETH, 0=BTC, 2=LTC). */
  coinType: number;
  /** Extended public key the addresses are derived from (xpub/zpub). */
  accountXpub: string;
  addressPrefix: string; // "0x" for EVM, "bc1" for native segwit, "ltc1" ...
}

export interface DerivedAddress {
  address: string;
  derivationPath: string;
}

/** BIP44 path for a user's deposit address. account=0, change=0 (external). */
export function depositPath(coinType: number, index: number): string {
  return `m/44'/${coinType}'/0'/0/${index}`;
}

/**
 * Derive a deposit address deterministically from (xpub, path). Real impl:
 * `HDKey.fromExtendedKey(xpub).derive(path).publicKey` then chain-specific
 * address encoding (keccak+checksum for EVM, bech32 for segwit).
 */
export function deriveAddress(cfg: ChainConfig, index: number): DerivedAddress {
  const path = depositPath(cfg.coinType, index);
  const digest = createHmac("sha256", cfg.accountXpub).update(path).digest("hex");

  let address: string;
  if (cfg.family === "evm") {
    // EVM addresses are the low 20 bytes; we mimic the shape (0x + 40 hex).
    address = "0x" + digest.slice(0, 40);
  } else {
    // UTXO native-segwit shape: prefix + data. Real impl bech32-encodes the
    // witness program; here we keep a stable prefixed identifier.
    address = cfg.addressPrefix + digest.slice(0, 38);
  }
  return { address, derivationPath: path };
}
