import { decodeFunctionData, parseAbi, parseEventLogs, zeroAddress, type Address, type Hex, type Transaction, type TransactionReceipt } from "viem";
import { erc20Abi, pairAbi, routerAbi } from "../constants/abis";

// WQMS.sol emits this event before making the native payment back to the router.
const withdrawalAbi = parseAbi(["event Withdrawal(address indexed account, uint256 amount)"]);
const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();

export function assertSubmittedIntent(
  transaction: Pick<Transaction, "from" | "to" | "input" | "value">,
  expected: { account: Address; to: Address; data: Hex; value: bigint },
) {
  if (!same(transaction.from, expected.account) || !transaction.to || !same(transaction.to, expected.to) ||
      transaction.input.toLowerCase() !== expected.data.toLowerCase() || transaction.value !== expected.value) {
    throw new Error("The submitted transaction does not match the authorized account and intent.");
  }
}

export function assertRouterSettlement(
  receipt: Pick<TransactionReceipt, "status" | "logs">,
  intent: {
    data: Hex;
    value: bigint;
    account: Address;
    recipient: Address;
    router: Address;
    pair: Address;
    wrapper: Address;
    route?: readonly Address[];
    pairs?: readonly Address[];
    intermediateOutputs?: readonly bigint[];
  },
) {
  const { router, pair, wrapper, account, recipient: expectedRecipient } = intent;
  const fail = () => new Error("The canonical receipt does not match the reviewed router settlement.");
  if (receipt.status !== "success" || same(pair, zeroAddress) ||
      !same(expectedRecipient, account)) throw fail();
  const call = decodeFunctionData({ abi: routerAbi, data: intent.data });
  const transferLogs = parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs });

  function requireTransfer(token: Address, from: Address, to: Address, value: bigint) {
    const matches = transferLogs.filter((event) => same(event.address, token) &&
      same(event.args.from, from) && same(event.args.to, to));
    if (matches.length !== 1 || matches[0].args.value !== value) throw fail();
  }

  function requireWithdrawal(amount: bigint) {
    const withdrawals = parseEventLogs({ abi: withdrawalAbi, logs: receipt.logs })
      .filter((event) => same(event.address, wrapper) && same(event.args.account, router));
    if (withdrawals.length !== 1 || withdrawals[0].args.amount !== amount) throw fail();
    requireTransfer(wrapper, router, zeroAddress, amount);
  }

  switch (call.functionName) {
    case "swapExactTokensForTokens":
    case "swapExactTokensForQMS":
    case "swapExactQMSForTokens": {
      const nativeInput = call.functionName === "swapExactQMSForTokens";
      const nativeOutput = call.functionName === "swapExactTokensForQMS";
      const [input, minimum, path, recipient] = nativeInput
        ? [intent.value, ...call.args]
        : call.args;
      if (path.length > 2) {
        if (intent.route && intent.route.length === path.length &&
            intent.route.some((address, index) => !same(address, path[index]))) throw fail();
        if (!intent.pairs || intent.pairs.length !== path.length - 1 ||
            intent.pairs.some((address) => same(address, zeroAddress))) throw fail();
        if (intent.intermediateOutputs &&
            intent.intermediateOutputs.length !== path.length - 2) throw fail();
        if (nativeInput ? !same(path[0], wrapper) : intent.value !== 0n) throw fail();
        if (nativeOutput && !same(path[path.length - 1], wrapper)) throw fail();
        if (!same(recipient, expectedRecipient)) throw fail();
        const swaps = parseEventLogs({ abi: pairAbi, eventName: "Swap", logs: receipt.logs });
        let previousOutput: bigint | undefined =
          nativeInput ? intent.value : call.args[0];
        for (let index = 0; index < intent.pairs.length; index++) {
          const pairAddress = intent.pairs[index];
          const hopSwaps = swaps.filter((event) => same(event.address, pairAddress));
          if (hopSwaps.length !== 1) throw fail();
          const hop = hopSwaps[0];
          const { sender, to, amount0In, amount1In, amount0Out, amount1Out } = hop.args;
          const inputIsToken0 = path[index].toLowerCase() < path[index + 1].toLowerCase();
          const received = inputIsToken0 ? amount0In : amount1In;
          const output = inputIsToken0 ? amount1Out : amount0Out;
          const wrongOutput = inputIsToken0 ? amount0Out : amount1Out;
          const expectedRecipientForHop = index + 1 < intent.pairs.length
            ? intent.pairs[index + 1]
            : nativeOutput ? router : expectedRecipient;
          if (!same(sender, router) || !same(to, expectedRecipientForHop) ||
              wrongOutput !== 0n || output <= 0n ||
              (index === 0
                ? nativeInput ? received !== intent.value : received !== call.args[0]
                : previousOutput !== undefined && received !== previousOutput)) throw fail();
          if (intent.intermediateOutputs && index < intent.intermediateOutputs.length &&
              intent.intermediateOutputs[index] !== output) throw fail();
          previousOutput = output;
        }
        if (previousOutput === undefined || previousOutput < minimum) throw fail();
        if (nativeOutput) {
          requireTransfer(wrapper, intent.pairs[intent.pairs.length - 1], router, previousOutput);
          requireWithdrawal(previousOutput);
        }
        return;
      }
      // The write guard currently authorizes only one pair. Its verified
      // token0/token1 ordering matches the address ordering used by _swap.
      if (path.length !== 2 || same(path[0], path[1]) || !same(recipient, expectedRecipient) ||
          (nativeInput ? !same(path[0], wrapper) : intent.value !== 0n) ||
          (nativeOutput && !same(path[1], wrapper))) throw fail();
      const swaps = parseEventLogs({ abi: pairAbi, eventName: "Swap", logs: receipt.logs })
        .filter((event) => same(event.address, pair));
      if (swaps.length !== 1) throw fail();
      const { sender, to, amount0In, amount1In, amount0Out, amount1Out } = swaps[0].args;
      const inputIsToken0 = path[0].toLowerCase() < path[1].toLowerCase();
      const received = inputIsToken0 ? amount0In : amount1In;
      const output = inputIsToken0 ? amount1Out : amount0Out;
      const wrongOutput = inputIsToken0 ? amount0Out : amount1Out;
      if (!same(sender, router) || !same(to, nativeOutput ? router : recipient) ||
          received < input || wrongOutput !== 0n || output <= 0n || output < minimum) throw fail();
      if (nativeOutput) {
        requireTransfer(wrapper, pair, router, output);
        requireWithdrawal(output);
      }
      return;
    }
    case "removeLiquidity":
    case "removeLiquidityQMS": {
      const nativeOutput = call.functionName === "removeLiquidityQMS";
      const [tokenA, tokenB, lp, minimumA, minimumB, recipient] = nativeOutput
        ? [call.args[0], wrapper, call.args[1], call.args[2], call.args[3], call.args[4]] as const
        : call.args;
      if (!same(recipient, expectedRecipient) || same(tokenA, tokenB) || intent.value !== 0n) throw fail();
      const burns = parseEventLogs({ abi: pairAbi, eventName: "Burn", logs: receipt.logs })
        .filter((event) => same(event.address, pair));
      if (burns.length !== 1) throw fail();
      const { sender, to, amount0, amount1 } = burns[0].args;
      const [amountA, amountB] = tokenA.toLowerCase() < tokenB.toLowerCase() ? [amount0, amount1] : [amount1, amount0];
      if (!same(sender, router) || !same(to, nativeOutput ? router : account) ||
          amountA <= 0n || amountB <= 0n || amountA < minimumA || amountB < minimumB) throw fail();
      requireTransfer(pair, account, router, lp);
      requireTransfer(pair, router, zeroAddress, lp);
      if (nativeOutput) {
        requireTransfer(tokenA, router, account, amountA);
        requireTransfer(wrapper, pair, router, amountB);
        requireWithdrawal(amountB);
      }
      return;
    }
    default:
      throw fail();
  }
}
