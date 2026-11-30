// Arc mainnet no se puede probar en un fork: anvil no emula su USDC nativo (ERC-20 y saldo nativo son el
// mismo saldo). En su lugar se SIMULA contra la red real con eth_call, dando saldo al pagador con un
// state override. No envía ninguna transacción.
//
//   pnpm test:arc      (o: node scripts/fork-tests/arc-sim.mjs [rpc])
//
// Comprueba la firma EIP-3009, el cobro, el mint y la comprobación de entrega del forwarder 2207.
import { createPublicClient, encodeFunctionData, http, parseAbi, parseEther, parseSignature, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { RELAYER } from "./config.mjs";

// Mantener igual que lib/networks.ts.
const USDC = "0x3600000000000000000000000000000000000000";
const FORWARDER = "0xeD83C2da43268a1E5fC3508EBDDB60959a4e7eD7";
const COLLECTION = "0x5C3f650120aba32D2c0F2bE6Dbeb048210C98564"; // secuencial, ~0,10 USDC

const pub = createPublicClient({ transport: http(process.argv[2] ?? "https://rpc.drpc.mainnet.arc.io") });
const abi = parseAbi([
    "function mintWithAuthorizationNativeUSDC(address,address,uint256,uint256,address,uint256,uint256,bytes32,uint8,bytes32,bytes32,address,uint256) payable",
    "function mintFee(uint256) view returns (uint256)", "function protocolFee() view returns (uint256)",
    "function balanceOf(address) view returns (uint256)", "function n2mVersion() view returns (uint256)", "function isRelayer(address) view returns (bool)",
    "error MintNotDelivered()", "error TransferFailed()", "error UnauthorizedRelayer()",
]);
const T = (type, name) => ({ name, type });
const payer = privateKeyToAccount(generatePrivateKey());
const funded = [{ address: payer.address, balance: parseEther("10") }];
let failed = false;
const check = (name, ok, detail = "") => { if (!ok) failed = true; console.log(`${ok ? "OK   " : "FALLO"} ${name}${detail ? ` · ${detail}` : ""}`); };

const version = await pub.readContract({ address: FORWARDER, abi, functionName: "n2mVersion" });
check("forwarder de Arc 2207+ con el relayer autorizado", version >= 2207n && (await pub.readContract({ address: FORWARDER, abi, functionName: "isRelayer", args: [RELAYER] })), `versión ${version}`);
const erc20Balance = await pub.call({ to: USDC, data: encodeFunctionData({ abi, functionName: "balanceOf", args: [payer.address] }), stateOverride: funded });
check("el saldo nativo simulado se ve como USDC ERC-20", BigInt(erc20Balance.data) === 10_000_000n, `${BigInt(erc20Balance.data)}`);

async function simulate(amount, stateOverride) {
    const fee = (await pub.readContract({ address: COLLECTION, abi, functionName: "mintFee", args: [amount] })) + (await pub.readContract({ address: COLLECTION, abi, functionName: "protocolFee" })) * amount;
    const price = (fee + 10n ** 12n - 1n) / 10n ** 12n; // nativeUsdcToErc20Amount del gateway
    const validBefore = BigInt((await pub.getBlock()).timestamp) + 3600n, nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const signature = await payer.signTypedData({
        domain: { name: "USDC", version: "2", chainId: 5042, verifyingContract: USDC },
        types: { TransferWithAuthorization: [T("address", "from"), T("address", "to"), T("uint256", "value"), T("uint256", "validAfter"), T("uint256", "validBefore"), T("bytes32", "nonce")] },
        primaryType: "TransferWithAuthorization",
        message: { from: payer.address, to: FORWARDER, value: price, validAfter: 0n, validBefore, nonce },
    });
    const { r, s, v, yParity } = parseSignature(signature);
    const args = [USDC, COLLECTION, price, fee, payer.address, 0n, validBefore, nonce, Number(v ?? 27n + BigInt(yParity)), r, s, payer.address, amount];
    try {
        await pub.simulateContract({ address: FORWARDER, abi, functionName: "mintWithAuthorizationNativeUSDC", args, account: RELAYER, stateOverride });
        return { ok: true, detail: `precio ${price}` };
    } catch (error) {
        return { ok: false, detail: `${error.cause?.data?.errorName ?? error.cause?.reason ?? error.shortMessage}` };
    }
}

for (const amount of [1n, 3n]) {
    const result = await simulate(amount, funded);
    check(`mint de ${amount} NFT con pago: la simulación pasa`, result.ok, result.detail);
}
// Control: sin saldo tiene que fallar. Si pasara, la simulación no estaría probando el cobro.
const control = await simulate(1n, undefined);
check("control sin saldo: revierte", !control.ok, control.detail);
process.exit(failed ? 1 : 0);
