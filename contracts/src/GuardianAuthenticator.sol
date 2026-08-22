// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title GuardianAuthenticator — a self-deployed EIP-8130 authenticator
/// @notice Implements `IAuthenticator`, the pluggable signature scheme EIP-8130's
/// `AccountConfiguration` STATICCALLs from `applySignedActorChanges`. The 0x79
/// transaction path only accepts the node's canonical authenticator table, so an
/// actor bound to THIS contract can change account config but can never
/// originate a transaction — a config-only guardian.
///
/// This one verifies a plain secp256k1 signature. Swapping `ecrecover` for a
/// Groth16 verify (zkEmail) is a drop-in: the interface, the digest, and the
/// returned actorId are unchanged, so the gas delta is purely the verifier.
contract GuardianAuthenticator {
    /// @notice The key allowed to authorize config changes for this actor.
    address public immutable guardian;

    /// @notice The actorId this authenticator vouches for. Matches EIP-8130's
    /// address-actor derivation, `bytes32(bytes20(addr))` (address in the HIGH
    /// bytes), so it is the same id a `k1` actor for `guardian` would have.
    bytes32 public immutable actorId;

    constructor(address guardian_) {
        guardian = guardian_;
        actorId = bytes32(bytes20(guardian_));
    }

    /// @param hash The `SignedActorChanges` digest, computed by AccountConfiguration
    /// over (account, chainId, sequence, actorChanges). We never see the changes
    /// themselves — signing the digest is signing the change set.
    /// @param data A 65-byte `r || s || v` secp256k1 signature over `hash`.
    /// @return The authenticated actorId. AccountConfiguration then looks this up
    /// in the account's actor table to decide whether it may make the change.
    function authenticate(bytes32 hash, bytes calldata data)
        external
        view
        returns (bytes32)
    {
        require(data.length == 65, "auth: sig must be 65 bytes");
        bytes32 r = bytes32(data[0:32]);
        bytes32 s = bytes32(data[32:64]);
        uint8 v = uint8(data[64]);
        // Production note: no s-value/malleability normalisation here. Harmless
        // for a config change (the digest pins account+chainId+sequence, so a
        // mauled signature applies the same change once) but a real deployment
        // should use OZ's ECDSA.recover.
        require(ecrecover(hash, v, r, s) == guardian, "auth: bad guardian sig");
        return actorId;
    }
}
