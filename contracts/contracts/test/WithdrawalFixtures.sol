// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Isolated Hardhat fixtures. These contracts are not deployment roles.
interface IWithdrawalPair {
    function burn(uint256 liquidity, address to) external returns (uint256, uint256);
}

contract WithdrawalToken {
    uint8 public immutable decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public rejectSender;
    address public shortPaySender;
    address public callbackPair;
    address public rejectPullOwner;
    address public shortPullOwner;
    bool public lockObserved;

    constructor(uint8 decimals_) { decimals = decimals_; }

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function setRejectSender(address sender) external { rejectSender = sender; }
    function setShortPaySender(address sender) external { shortPaySender = sender; }
    function setRejectPullOwner(address owner) external { rejectPullOwner = owner; }
    function setShortPullOwner(address owner) external { shortPullOwner = owner; }
    function setCallbackPair(address pair) external { callbackPair = pair; }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address owner, address to, uint256 amount) external returns (bool) {
        if (owner == rejectPullOwner) return false;
        allowance[owner][msg.sender] -= amount;
        balanceOf[owner] -= amount;
        balanceOf[to] += owner == shortPullOwner ? amount - 1 : amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (msg.sender == rejectSender) return false;
        if (msg.sender == callbackPair) {
            try IWithdrawalPair(callbackPair).burn(1, address(this)) {
                revert("Fixture: reentrant burn succeeded");
            } catch Error(string memory reason) {
                require(keccak256(bytes(reason)) == keccak256("Pair: locked"), "Fixture: unexpected revert");
                lockObserved = true;
            }
        }
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += msg.sender == shortPaySender ? amount - 1 : amount;
        return true;
    }
}

contract RejectQMS {
    receive() external payable { revert("Fixture: rejects QMS"); }
}
