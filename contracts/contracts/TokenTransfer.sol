// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20Settlement {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

library TokenTransfer {
    function balance(address token, address account) internal view returns (uint256) {
        (bool success, bytes memory data) = token.staticcall(abi.encodeCall(IERC20Settlement.balanceOf, (account)));
        require(success && data.length == 32, "Token: invalid balance");
        return abi.decode(data, (uint256));
    }

    function callTransfer(address token, bytes memory payload, string memory failure) internal {
        require(token.code.length != 0, "Token: no code");
        (bool success, bytes memory data) = token.call(payload);
        require(success && (data.length == 0 || (data.length == 32 && abi.decode(data, (uint256)) == 1)), failure);
    }

    function exactMovement(
        address token, address from, address to, uint256 amount, uint256 beforeFrom, uint256 beforeTo
    ) internal view returns (bool) {
        uint256 afterTo = balance(token, to);
        return beforeFrom >= amount && balance(token, from) == beforeFrom - amount &&
            afterTo >= beforeTo && afterTo - beforeTo == amount;
    }
}
