// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IBoundaryToken {
    function approve(address spender, uint256 amount) external returns (bool);
}

// Exercises ordinary contract recipients and payer callbacks on isolated Hardhat.
contract RouterBoundaryReceiver {
    address public immutable router;
    uint256 public received;
    uint256 public calls;
    bool public reject;
    bool public lockObserved;
    bytes private nestedCall;

    constructor(address router_) { router = router_; }

    function configure(bool reject_, bytes calldata nestedCall_) external {
        reject = reject_;
        nestedCall = nestedCall_;
    }

    function approve(address token, uint256 amount) external {
        require(IBoundaryToken(token).approve(router, amount), "Fixture: approve failed");
    }

    function execute(bytes calldata data) external payable {
        (bool success, bytes memory error) = router.call{value: msg.value}(data);
        if (!success) {
            assembly { revert(add(error, 32), mload(error)) }
        }
    }

    receive() external payable {
        require(!reject, "Fixture: rejects QMS");
        received += msg.value;
        calls++;
        if (nestedCall.length != 0) {
            (bool success, bytes memory data) = router.call(nestedCall);
            require(!success && keccak256(data) == keccak256(abi.encodeWithSignature("Error(string)", "Router: locked")),
                "Fixture: expected router lock");
            lockObserved = true;
        }
    }
}

// Returns an inconsistent mapping to exercise the router's pair validation.
contract RouterBoundaryFactory {
    address public pair;
    address public firstAsset;

    function configure(address pair_, address firstAsset_) external {
        pair = pair_;
        firstAsset = firstAsset_;
    }

    function allPairsLength() external pure returns (uint256) { return 0; }

    function getPair(address first, address) external view returns (address) {
        return firstAsset == address(0) || firstAsset == first ? pair : address(0);
    }
}
