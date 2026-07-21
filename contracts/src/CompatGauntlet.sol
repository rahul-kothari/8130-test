// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Each function encodes one caller-shape pattern found in real dapps.
/// A call that reverts = that dapp pattern rejects this account state.
/// Run with real transactions (not eth_call) so tx.origin/msg.sender are honest.
contract CompatGauntlet {
    mapping(address => uint256) public lastActionBlock;

    /// 1. Classic EOA / flash-loan gate.
    function gateTxOriginSender() external {
        require(tx.origin == msg.sender, "gate: not direct EOA");
    }

    /// 2. Strict extcodesize gate (old OpenZeppelin isContract idiom).
    function gateCodeLenZero() external {
        require(msg.sender.code.length == 0, "gate: contract caller");
    }

    /// 3. Post-Pectra heuristic: allow empty code OR a 0xef0100 delegation designator.
    function gate7702Aware() external {
        bytes memory code = msg.sender.code;
        bool bare = code.length == 0;
        bool delegated = code.length == 23 &&
            code[0] == 0xef && code[1] == 0x01 && code[2] == 0x00;
        require(bare || delegated, "gate: full contract caller");
    }

    /// 4. tx.origin used for *authorization* (not just EOA-detection).
    ///    Caller passes the address it believes is the human owner.
    function gateTxOriginAuth(address owner) external {
        require(tx.origin == owner, "auth: tx.origin != owner");
    }

    /// 5. 2300-gas stipend refund — breaks if the caller's receive() needs more gas.
    function refundViaTransfer() external payable {
        require(msg.value > 0, "send some wei");
        payable(msg.sender).transfer(msg.value);
    }

    /// 6. One-action-per-block guard (naive sybil/bot throttle).
    function oncePerBlock() external {
        require(lastActionBlock[msg.sender] < block.number, "once per block");
        lastActionBlock[msg.sender] = block.number;
    }

    /// Diagnostic: what does this contract actually see for a given caller?
    function probe() external view returns (address origin, address sender, uint256 senderCodeLen) {
        return (tx.origin, msg.sender, msg.sender.code.length);
    }
}
