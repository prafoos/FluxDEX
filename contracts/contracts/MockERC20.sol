// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public immutable totalSupply;
    uint256 public immutable faucetAllocation;
    uint256 public remainingFaucetInventory;
    uint256 public immutable faucetAmount;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 amount);
    event Approval(address indexed owner, address indexed spender, uint256 amount);

    constructor(string memory name_, string memory symbol_, uint256 initialSupply, uint256 faucetAllocation_, uint256 faucetAmount_) {
        require(faucetAmount_ != 0 && faucetAllocation_ >= faucetAmount_ &&
            faucetAllocation_ <= initialSupply && faucetAllocation_ % faucetAmount_ == 0,
            "MockERC20: invalid faucet terms");
        name = name_;
        symbol = symbol_;
        faucetAmount = faucetAmount_;
        totalSupply = initialSupply;
        faucetAllocation = faucetAllocation_;
        remainingFaucetInventory = faucetAllocation_;
        balanceOf[address(this)] = faucetAllocation_;
        emit Transfer(address(0), address(this), faucetAllocation_);
        uint256 operatorAllocation = initialSupply - faucetAllocation_;
        if (operatorAllocation != 0) {
            balanceOf[msg.sender] = operatorAllocation;
            emit Transfer(address(0), msg.sender, operatorAllocation);
        }
    }

    function faucetState() external view returns (uint256 supply, uint256 allocation, uint256 claim, uint256 remaining) {
        return (totalSupply, faucetAllocation, faucetAmount, remainingFaucetInventory);
    }

    function faucet() external {
        uint256 remaining = remainingFaucetInventory;
        require(remaining >= faucetAmount, "MockERC20: faucet exhausted");
        remainingFaucetInventory = remaining - faucetAmount;
        _transfer(address(this), msg.sender, faucetAmount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            require(allowed >= amount, "MockERC20: insufficient allowance");
            allowance[from][msg.sender] = allowed - amount;
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) private {
        require(to != address(0), "MockERC20: zero recipient");
        require(balanceOf[from] >= amount, "MockERC20: insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}
