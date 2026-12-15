// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./TokenTransfer.sol";

interface IWQMS is IERC20Settlement {
    function decimals() external view returns (uint8);
    function deposit() external payable;
    function withdraw(uint256) external;
}

interface IDexFactory {
    function allPairsLength() external view returns (uint256);
    function getPair(address, address) external view returns (address);
    function createPair(address, address) external returns (address);
}

interface IDexPair {
    function factory() external view returns (address);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function reserve0() external view returns (uint256);
    function reserve1() external view returns (uint256);
    function mint(address) external returns (uint256);
    function burn(uint256, address) external returns (uint256, uint256);
    function swap(uint256, uint256, address) external;
    function transferFrom(address, address, uint256) external returns (bool);
}

contract DEXRouter {
    address public immutable factory;
    address public immutable WQMS;
    uint256 private unlocked = 1;

    modifier ensure(uint256 deadline) {
        require(deadline >= block.timestamp, "Router: expired");
        _;
    }

    modifier lock() {
        require(unlocked == 1, "Router: locked");
        unlocked = 0;
        _;
        unlocked = 1;
    }

    constructor(address factory_, address wqms_) {
        require(factory_ != wqms_ && factory_.code.length != 0 && wqms_.code.length != 0, "Router: invalid dependency");
        IDexFactory(factory_).allPairsLength();
        require(IWQMS(wqms_).decimals() == 18, "Router: invalid wrapper");
        TokenTransfer.balance(wqms_, address(this));
        factory = factory_;
        WQMS = wqms_;
    }

    receive() external payable { require(msg.sender == WQMS, "Router: unexpected QMS"); }

    function addLiquidity(address tokenA, address tokenB, uint256 amountADesired, uint256 amountBDesired, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) external ensure(deadline) lock returns (uint256 amountA, uint256 amountB, uint256 liquidity) {
        require(to != address(this), "Router: invalid LP recipient");
        _checkRecipient(to, tokenA, tokenB);
        address pair;
        (pair, amountA, amountB) = _prepareDeposit(tokenA, tokenB, amountADesired, amountBDesired, amountAMin, amountBMin);
        require(to != pair, "Router: invalid recipient");
        _depositTokens(pair, tokenA, tokenB, amountA, amountB);
        liquidity = IDexPair(pair).mint(to);
    }

    function addLiquidityQMS(address token, uint256 amountTokenDesired, uint256 amountTokenMin, uint256 amountQMSMin, address to, uint256 deadline) external payable ensure(deadline) lock returns (uint256 amountToken, uint256 amountQMS, uint256 liquidity) {
        require(to != address(this), "Router: invalid LP recipient");
        _checkRecipient(to, token, WQMS);
        address pair;
        (pair, amountToken, amountQMS) = _prepareDeposit(token, WQMS, amountTokenDesired, msg.value, amountTokenMin, amountQMSMin);
        require(to != pair, "Router: invalid recipient");
        uint256 beforeToken = TokenTransfer.balance(token, pair);
        uint256 beforeWrapped = TokenTransfer.balance(WQMS, pair);
        _safeTransferFrom(token, msg.sender, pair, amountToken);
        _wrap(amountQMS);
        _safeTransfer(WQMS, pair, amountQMS);
        _checkDeposit(pair, token, WQMS, beforeToken, beforeWrapped, amountToken, amountQMS);
        liquidity = IDexPair(pair).mint(to);
        if (msg.value > amountQMS) _safeTransferQMS(msg.sender, msg.value - amountQMS);
    }

    function removeLiquidity(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to, uint256 deadline) public ensure(deadline) lock returns (uint256 amountA, uint256 amountB) {
        _checkRecipient(to, tokenA, tokenB);
        return _removeLiquidity(tokenA, tokenB, liquidity, amountAMin, amountBMin, to);
    }

    function removeLiquidityQMS(address token, uint256 liquidity, uint256 amountTokenMin, uint256 amountQMSMin, address to, uint256 deadline) external ensure(deadline) lock returns (uint256 amountToken, uint256 amountQMS) {
        _checkRecipient(to, token, WQMS);
        require(token != WQMS && token.code.length != 0, "Router: invalid assets");
        uint256 tokenBefore = TokenTransfer.balance(token, address(this));
        (amountToken, amountQMS) = _removeLiquidity(token, WQMS, liquidity, amountTokenMin, amountQMSMin, address(this));
        _safeTransfer(token, to, amountToken);
        _unwrapAndPay(to, amountQMS);
        require(TokenTransfer.balance(token, address(this)) >= tokenBefore, "Router: withdrawal used existing balance");
    }

    function _removeLiquidity(address tokenA, address tokenB, uint256 liquidity, uint256 amountAMin, uint256 amountBMin, address to) private returns (uint256 amountA, uint256 amountB) {
        require(liquidity != 0, "Pair: invalid LP amount");
        address pair = _lookupPair(tokenA, tokenB);
        require(pair != address(0), "Router: pair missing");
        require(to != pair, "Router: invalid recipient");
        uint256 beforeA = TokenTransfer.balance(tokenA, to);
        uint256 beforeB = TokenTransfer.balance(tokenB, to);
        require(IDexPair(pair).transferFrom(msg.sender, address(this), liquidity), "Router: LP transfer failed");
        (uint256 amount0, uint256 amount1) = IDexPair(pair).burn(liquidity, to);
        (amountA, amountB) = tokenA < tokenB ? (amount0, amount1) : (amount1, amount0);
        require(amountA >= amountAMin && amountB >= amountBMin, "Router: insufficient liquidity amount");
        require(TokenTransfer.balance(tokenA, to) == beforeA + amountA &&
            TokenTransfer.balance(tokenB, to) == beforeB + amountB, "Router: incomplete withdrawal");
    }

    function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external ensure(deadline) lock returns (uint256[] memory amounts) {
        address[] memory pairs;
        (amounts, pairs) = _quote(amountIn, path);
        _checkSwap(to, path, pairs, amounts[path.length - 1], amountOutMin);
        _safeTransferFrom(path[0], msg.sender, pairs[0], amountIn);
        _swap(amounts, path, pairs, to);
    }

    function swapExactQMSForTokens(uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external payable ensure(deadline) lock returns (uint256[] memory amounts) {
        require(path.length >= 2 && path[0] == WQMS, "Router: invalid QMS path");
        address[] memory pairs;
        (amounts, pairs) = _quote(msg.value, path);
        _checkSwap(to, path, pairs, amounts[path.length - 1], amountOutMin);
        _wrap(msg.value);
        _safeTransfer(WQMS, pairs[0], msg.value);
        _swap(amounts, path, pairs, to);
    }

    function swapExactTokensForQMS(uint256 amountIn, uint256 amountOutMin, address[] calldata path, address to, uint256 deadline) external ensure(deadline) lock returns (uint256[] memory amounts) {
        require(path.length >= 2 && path[path.length - 1] == WQMS, "Router: invalid QMS path");
        address[] memory pairs;
        (amounts, pairs) = _quote(amountIn, path);
        uint256 output = amounts[path.length - 1];
        _checkSwap(to, path, pairs, output, amountOutMin);
        _safeTransferFrom(path[0], msg.sender, pairs[0], amountIn);
        _swap(amounts, path, pairs, address(this));
        _unwrapAndPay(to, output);
    }

    function getAmountsOut(uint256 amountIn, address[] memory path) public view returns (uint256[] memory amounts) {
        (amounts, ) = _quote(amountIn, path);
    }

    function _quote(uint256 amountIn, address[] memory path) private view returns (uint256[] memory amounts, address[] memory pairs) {
        require(path.length >= 2, "Router: invalid path");
        require(amountIn != 0, "Router: zero amount");
        amounts = new uint256[](path.length);
        pairs = new address[](path.length - 1);
        amounts[0] = amountIn;
        for (uint256 i; i < pairs.length; i++) {
            address pair = _lookupPair(path[i], path[i + 1]);
            require(pair != address(0), "Router: pair missing");
            for (uint256 j; j < i; j++) require(pairs[j] != pair, "Router: repeated pair");
            pairs[i] = pair;
            (uint256 reserveIn, uint256 reserveOut) = _reserves(pair, path[i], path[i + 1]);
            require(reserveIn > 0 && reserveOut > 0, "Router: insufficient reserves");
            uint256 amountInWithFee = amounts[i] * 997;
            amounts[i + 1] = amountInWithFee * reserveOut / (reserveIn * 1000 + amountInWithFee);
            require(amounts[i + 1] != 0, "Router: insufficient output");
        }
    }

    function _checkSwap(address to, address[] calldata path, address[] memory pairs, uint256 output, uint256 minimum) private view {
        require(output >= minimum, "Router: insufficient output");
        _checkRecipient(to, path[path.length - 2], path[path.length - 1]);
        for (uint256 i; i < pairs.length; i++) require(to != pairs[i], "Router: invalid recipient");
    }

    function _checkRecipient(address to, address tokenA, address tokenB) private view {
        require(to != address(0) && to != address(this) && to != tokenA && to != tokenB, "Router: invalid recipient");
    }

    function _prepareDeposit(address a, address b, uint256 desiredA, uint256 desiredB, uint256 minA, uint256 minB) private returns (address pair, uint256 amountA, uint256 amountB) {
        require(desiredA != 0 && desiredB != 0, "Router: zero amount");
        require(desiredA >= minA && desiredB >= minB, "Router: insufficient optimal amount");
        pair = _lookupPair(a, b);
        (amountA, amountB) = (desiredA, desiredB);
        if (pair != address(0)) {
            (uint256 reserveA, uint256 reserveB) = _reserves(pair, a, b);
            if (reserveA != 0 || reserveB != 0) {
                require(reserveA != 0 && reserveB != 0, "Router: insufficient reserves");
                uint256 optimalB = desiredA * reserveB / reserveA;
                if (optimalB <= desiredB) amountB = optimalB;
                else amountA = desiredB * reserveA / reserveB;
            }
        }
        require(amountA != 0 && amountB != 0, "Router: zero amount");
        require(amountA >= minA && amountB >= minB, "Router: insufficient optimal amount");
        if (pair == address(0)) {
            address created = IDexFactory(factory).createPair(a, b);
            pair = _lookupPair(a, b);
            require(pair != address(0) && pair == created, "Router: invalid pair");
        }
    }

    function _lookupPair(address a, address b) private view returns (address pair) {
        require(a != b && a.code.length != 0 && b.code.length != 0, "Router: invalid assets");
        pair = IDexFactory(factory).getPair(a, b);
        require(pair == IDexFactory(factory).getPair(b, a), "Router: invalid pair");
        if (pair == address(0)) return pair;
        (address token0, address token1) = a < b ? (a, b) : (b, a);
        require(pair.code.length != 0 && IDexPair(pair).factory() == factory &&
            IDexPair(pair).token0() == token0 && IDexPair(pair).token1() == token1, "Router: invalid pair");
    }

    function _reserves(address pair, address a, address b) private view returns (uint256, uint256) {
        return a < b ? (IDexPair(pair).reserve0(), IDexPair(pair).reserve1()) :
            (IDexPair(pair).reserve1(), IDexPair(pair).reserve0());
    }

    function _swap(uint256[] memory amounts, address[] calldata path, address[] memory pairs, address to) private {
        for (uint256 i; i < pairs.length; i++) {
            address pair = pairs[i];
            address output = path[i + 1];
            address recipient = i + 1 < pairs.length ? pairs[i + 1] : to;
            uint256 value = amounts[i + 1];
            uint256 debitBefore = TokenTransfer.balance(output, pair);
            uint256 creditBefore = TokenTransfer.balance(output, recipient);
            if (path[i] < output) IDexPair(pair).swap(0, value, recipient);
            else IDexPair(pair).swap(value, 0, recipient);
            _checkMovement(output, pair, recipient, value, debitBefore, creditBefore);
        }
    }

    function _depositTokens(address pair, address a, address b, uint256 amountA, uint256 amountB) private {
        uint256 beforeA = TokenTransfer.balance(a, pair);
        uint256 beforeB = TokenTransfer.balance(b, pair);
        _safeTransferFrom(a, msg.sender, pair, amountA);
        _safeTransferFrom(b, msg.sender, pair, amountB);
        _checkDeposit(pair, a, b, beforeA, beforeB, amountA, amountB);
    }

    function _checkDeposit(address pair, address a, address b, uint256 beforeA, uint256 beforeB, uint256 amountA, uint256 amountB) private view {
        require(TokenTransfer.balance(a, pair) == beforeA + amountA &&
            TokenTransfer.balance(b, pair) == beforeB + amountB, "Router: inexact liquidity deposit");
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) private {
        uint256 debitBefore = TokenTransfer.balance(token, from);
        uint256 creditBefore = TokenTransfer.balance(token, to);
        TokenTransfer.callTransfer(token, abi.encodeCall(IERC20Settlement.transferFrom, (from, to, value)), "Router: transferFrom failed");
        _checkMovement(token, from, to, value, debitBefore, creditBefore);
    }

    function _safeTransfer(address token, address to, uint256 value) private {
        uint256 debitBefore = TokenTransfer.balance(token, address(this));
        uint256 creditBefore = TokenTransfer.balance(token, to);
        TokenTransfer.callTransfer(token, abi.encodeCall(IERC20Settlement.transfer, (to, value)), "Router: transfer failed");
        _checkMovement(token, address(this), to, value, debitBefore, creditBefore);
    }

    function _checkMovement(address token, address from, address to, uint256 value, uint256 debitBefore, uint256 creditBefore) private view {
        require(TokenTransfer.exactMovement(token, from, to, value, debitBefore, creditBefore),
            "Router: inexact token transfer");
    }

    function _wrap(uint256 amount) private {
        uint256 qmsBefore = address(this).balance;
        uint256 wrappedBefore = TokenTransfer.balance(WQMS, address(this));
        IWQMS(WQMS).deposit{value: amount}();
        require(address(this).balance == qmsBefore - amount &&
            TokenTransfer.balance(WQMS, address(this)) == wrappedBefore + amount, "Router: incomplete wrap");
    }

    function _unwrapAndPay(address to, uint256 amount) private {
        uint256 qmsBefore = address(this).balance;
        uint256 wrappedBefore = TokenTransfer.balance(WQMS, address(this));
        require(wrappedBefore >= amount, "Router: incomplete unwrap");
        IWQMS(WQMS).withdraw(amount);
        require(address(this).balance == qmsBefore + amount &&
            TokenTransfer.balance(WQMS, address(this)) == wrappedBefore - amount, "Router: incomplete unwrap");
        _safeTransferQMS(to, amount);
    }

    function _safeTransferQMS(address to, uint256 amount) private {
        (bool success, ) = to.call{value: amount}("");
        require(success, "Router: QMS transfer failed");
    }
}
