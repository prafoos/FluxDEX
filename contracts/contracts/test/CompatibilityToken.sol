// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Isolated compatibility fixture. Transfer and transferFrom can fail independently.
contract CompatibilityToken {
    enum Behavior { Exact, NoReturn, FalseReturn, Malformed, NoMovement, Revert, ShortCredit, ExtraDebit }
    uint8 private immutable scale;
    bool public malformedDecimals;
    string public constant name = "Wrapped QMS";
    string public constant symbol = "WQMS";
    mapping(address => uint256) private balances;
    mapping(address => mapping(address => uint256)) public allowance;
    Behavior public pull;
    Behavior public pay;
    uint8 public balanceMode;
    address public callbackRouter;
    uint256 public callbacks;

    constructor(uint8 scale_) { scale = scale_; }

    function configureMalformedDecimals(bool malformed) external { malformedDecimals = malformed; }
    function decimals() external view returns (uint8) {
        if (malformedDecimals) assembly { return(0, 1) }
        return scale;
    }

    function configure(Behavior pull_, Behavior pay_, uint8 balanceMode_) external {
        pull = pull_;
        pay = pay_;
        balanceMode = balanceMode_;
    }

    function configureCallback(address router) external { callbackRouter = router; }
    function mint(address account, uint256 amount) external { balances[account] += amount; }
    function burn(address account, uint256 amount) external { balances[account] -= amount; }
    function balanceOf(address account) external view returns (uint256) {
        require(balanceMode != 1, "Fixture: balance reverted");
        if (balanceMode == 2) assembly { return(0, 1) }
        return balanceMode == 3 ? 1 : balances[account];
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        allowance[from][msg.sender] -= value;
        return _move(from, to, value, pull);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        return _move(msg.sender, to, value, pay);
    }

    function _move(address from, address to, uint256 value, Behavior behavior) private returns (bool) {
        if (behavior == Behavior.FalseReturn) return false;
        if (behavior == Behavior.Malformed) assembly { mstore(0, 2) return(0, 32) }
        if (behavior == Behavior.NoMovement) return true;
        require(behavior != Behavior.Revert, "Fixture: transfer reverted");
        if (callbackRouter != address(0)) {
            (bool ok, bytes memory result) = callbackRouter.call(
                abi.encodeWithSignature("removeLiquidity(address,address,uint256,uint256,uint256,address,uint256)",
                    address(0), address(0), 0, 0, 0, address(0), block.timestamp)
            );
            require(!ok && keccak256(result) == keccak256(abi.encodeWithSignature("Error(string)", "Router: locked")),
                "Fixture: expected router lock");
            callbacks++;
        }
        balances[from] -= behavior == Behavior.ExtraDebit ? value + 1 : value;
        balances[to] += behavior == Behavior.ShortCredit ? value - 1 : value;
        if (behavior == Behavior.NoReturn) assembly { return(0, 0) }
        return true;
    }
}
