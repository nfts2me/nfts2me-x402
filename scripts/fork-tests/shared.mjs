// Utilidades comunes de las pruebas en fork. Ver README.md de esta carpeta.
//
// Importan los helpers REALES del gateway (lib/*.ts) gracias al "type stripping" de Node (>= 22.18).
// Solo se pueden importar los ficheros de lib/ que no importan otros módulos del proyecto sin extensión:
// mintOptions.ts, forwarderMintCall.ts y mintReceipt.ts.
import {
    createPublicClient, createTestClient, createWalletClient, encodeAbiParameters, http, keccak256, parseAbi, parseEther,
    parseSignature, toHex, zeroAddress,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { encodeMintCalldata, toCustomFunctionName, withCustomMintFunctions } from "../../lib/forwarderMintCall.ts";
import { countErc721MintsTo } from "../../lib/mintReceipt.ts";

export { ANVIL_PORT, ANVIL_URL, NETWORKS, RELAYER } from "./config.mjs";
import { ANVIL_URL, NETWORKS, RELAYER } from "./config.mjs";

const A = (type, name) => ({ name, type });
const AUTH_INPUTS = [
    A("address", "payer"), A("uint256", "validAfter"), A("uint256", "validBefore"), A("bytes32", "nonce"),
    A("uint8", "v"), A("bytes32", "r"), A("bytes32", "s"), A("address", "to"), A("uint256", "nftAmount"),
];
const mintFunction = (name, head) => ({ name, type: "function", stateMutability: "payable", outputs: [], inputs: [...head, ...AUTH_INPUTS] });

/**
 * ABI del forwarder como la tiene el handler: las funciones normales, y las `*Custom` derivadas con el
 * mismo helper que usa el gateway (withCustomMintFunctions).
 */
export const FORWARDER_ABI = [
    ...withCustomMintFunctions([
        mintFunction("mintWithAuthorization", [A("address", "erc20"), A("address", "collection"), A("uint256", "erc20Amount")]),
        mintFunction("mintWithAuthorizationNative", [A("address", "erc20"), A("address", "collection"), A("address", "pool"), A("uint256", "erc20Amount"), A("uint256", "mintingFeeAmount")]),
        mintFunction("mintWithAuthorizationUSDCWithNativeProtocolFee", [A("address", "erc20"), A("address", "collection"), A("address", "pool"), A("uint256", "erc20Amount"), A("uint256", "protocolFeeAmount"), A("uint256", "erc20MintingFeeAmount")]),
    ]),
    ...parseAbi([
        "function quoteUSDCForNative(address pool, uint256 nativeAmount) view returns (uint256)",
        "function n2mVersion() view returns (uint256)",
        "function isRelayer(address) view returns (bool)",
        "error MintNotDelivered()", "error TransferFailed()", "error UnauthorizedRelayer()", "error SwapFailed()",
        "error SwapNoOutput()", "error InvalidPool()", "error AddressZero()",
    ]),
];

export const COLLECTION_ABI = parseAbi([
    "function balanceOf(address) view returns (uint256)", "function ownerOf(uint256) view returns (address)",
    "function tokenURI(uint256) view returns (string)", "function mintFee(uint256) view returns (uint256)",
    "function protocolFee() view returns (uint256)", "function erc20PaymentAddress() view returns (address)",
    "function mintingType() view returns (uint8)", "function collectionSize() view returns (uint256)",
    "function totalSupply() view returns (uint256)", "function name() view returns (string)",
    "function version() view returns (string)", "function transferFrom(address,address,uint256)",
    "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);

/** Clientes contra el fork local, con el relayer suplantado y un pagador nuevo con USDC. */
export async function setupFork(networkName) {
    const network = NETWORKS[networkName];
    if (!network) throw new Error(`Red desconocida: ${networkName}. Opciones: ${Object.keys(NETWORKS).join(", ")}`);
    const transport = http(ANVIL_URL);
    const pub = createPublicClient({ chain: network.chain, transport });
    const test = createTestClient({ chain: network.chain, transport, mode: "anvil" });
    const relayer = createWalletClient({ chain: network.chain, transport, account: RELAYER });
    const payer = privateKeyToAccount(generatePrivateKey());

    await test.impersonateAccount({ address: RELAYER });
    await test.setBalance({ address: RELAYER, value: parseEther("100") });
    // USDC de Circle (FiatToken): los saldos están en el mapping del slot 9.
    const balanceSlot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [payer.address, 9n]));
    await test.setStorageAt({ address: network.usdc, index: balanceSlot, value: toHex(5_000_000_000n, { size: 32 }) });

    const read = (address, functionName, args = []) => pub.readContract({ address, abi: COLLECTION_ABI, functionName, args });
    const usdcOf = (address) => read(network.usdc, "balanceOf", [address]);
    if ((await usdcOf(payer.address)) !== 5_000_000_000n) throw new Error("No se ha podido dar USDC al pagador en el fork");

    const domain = { name: await read(network.usdc, "name"), version: await read(network.usdc, "version"), chainId: network.chain.id, verifyingContract: network.usdc };
    const version = await pub.readContract({ address: network.forwarder, abi: FORWARDER_ABI, functionName: "n2mVersion" });
    const isRelayer = await pub.readContract({ address: network.forwarder, abi: FORWARDER_ABI, functionName: "isRelayer", args: [RELAYER] });
    console.log(`${network.chain.name}: forwarder ${network.forwarder} · versión ${version} · relayer autorizado: ${isRelayer}`);
    if (version < 2206n || !isRelayer) throw new Error("El forwarder no es 2206+ o el relayer no está autorizado");

    return { network, pub, test, relayer, payer, read, usdcOf, domain };
}

/** Firma una autorización EIP-3009 del pagador hacia el forwarder, como haría un cliente x402. */
export async function signAuthorization(ctx, value) {
    const { pub, payer, domain, network } = ctx;
    const validBefore = BigInt((await pub.getBlock()).timestamp) + 3600n;
    const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const signature = await payer.signTypedData({
        domain,
        types: { TransferWithAuthorization: [A("address", "from"), A("address", "to"), A("uint256", "value"), A("uint256", "validAfter"), A("uint256", "validBefore"), A("bytes32", "nonce")] },
        primaryType: "TransferWithAuthorization",
        message: { from: payer.address, to: network.forwarder, value, validAfter: 0n, validBefore, nonce },
    });
    const { r, s, v, yParity } = parseSignature(signature);
    return [payer.address, 0n, validBefore, nonce, Number(v ?? 27n + BigInt(yParity)), r, s, payer.address];
}

/**
 * Construye la llamada al forwarder igual que el handler del gateway: misma elección de función, misma
 * fórmula de precio (1 % de margen cuando hay swap) y, si el mint no es secuencial, la función `*Custom`
 * con el calldata de encodeMintCalldata.
 */
export async function buildForwarderCall(ctx, collection, amount, mintRequest) {
    const { pub, read, network, payer } = ctx;
    const [erc20, mintFee, protocolFeeForOne] = [
        await read(collection, "erc20PaymentAddress"), await read(collection, "mintFee", [amount]), await read(collection, "protocolFee").catch(() => 0n),
    ];
    const protocolFee = protocolFeeForOne * amount;
    const quote = await pub.readContract({ address: network.forwarder, abi: FORWARDER_ABI, functionName: "quoteUSDCForNative", args: [network.pool, 10n ** 18n] });
    const withSlippage = (native) => (((native * quote) / 10n ** 18n) * 101n + 99n) / 100n;

    let functionName, head, price;
    if (erc20 !== zeroAddress && protocolFee === 0n) {
        price = mintFee; functionName = "mintWithAuthorization"; head = [network.usdc, collection, price];
    } else if (erc20 !== zeroAddress) {
        price = mintFee + withSlippage(protocolFee); functionName = "mintWithAuthorizationUSDCWithNativeProtocolFee"; head = [network.usdc, collection, network.pool, price, protocolFee, mintFee];
    } else {
        price = withSlippage(mintFee + protocolFee); functionName = "mintWithAuthorizationNative"; head = [network.usdc, collection, network.pool, price, mintFee + protocolFee];
    }
    let args = [...head, ...(await signAuthorization(ctx, price)), amount];
    const mintCalldata = encodeMintCalldata(mintRequest, payer.address, amount);
    if (mintCalldata !== null) {
        functionName = toCustomFunctionName(functionName);
        args = [...args, mintCalldata];
    }
    return { functionName, args, price };
}

/** Envía la llamada desde el relayer y devuelve qué ha pasado: estado, NFTs recibidos, USDC cobrado y recibo. */
export async function sendFromRelayer(ctx, collection, call) {
    const { pub, relayer, payer, network, read, usdcOf } = ctx;
    const request = { address: network.forwarder, abi: FORWARDER_ABI, functionName: call.functionName, args: call.args };
    const [nftsBefore, usdcBefore] = [await read(collection, "balanceOf", [payer.address]), await usdcOf(payer.address)];
    let outcome, receipt;
    try {
        await pub.simulateContract({ ...request, account: RELAYER });
        const gas = await pub.estimateContractGas({ ...request, account: RELAYER });
        receipt = await pub.waitForTransactionReceipt({ hash: await relayer.writeContract({ ...request, gas: (gas * 13n) / 10n }) });
        outcome = receipt.status;
    } catch (error) {
        outcome = `revierte (${error.cause?.data?.errorName ?? error.cause?.reason ?? error.cause?.signature ?? error.shortMessage})`;
    }
    return {
        outcome,
        receipt,
        gasUsed: receipt?.gasUsed,
        minted: (await read(collection, "balanceOf", [payer.address])) - nftsBefore,
        paid: usdcBefore - (await usdcOf(payer.address)),
        mintLogs: receipt ? countErc721MintsTo(receipt.logs, collection, payer.address) : 0,
    };
}

/**
 * SOLO EN EL FORK: cambia el tipo de mint de una colección 721NS escribiendo su storage.
 * RANDOM, SPECIFY y CUSTOM_URI comparten implementación (N2MERC721NS) y solo cambia `_mintingType`
 * (slot 0, byte 14 en las implementaciones 2030+). Sirve para probar tipos de los que no hay colección con
 * mint abierto en la testnet. Se comprueba antes que el byte coincide con mintingType() y después que ha cambiado.
 */
export async function setMintingTypeOnFork(ctx, collection, mintingType) {
    const { pub, test, read } = ctx;
    const SHIFT = 14n * 8n;
    const slot = BigInt(await pub.getStorageAt({ address: collection, slot: "0x0" }));
    const current = Number((slot >> SHIFT) & 0xffn);
    if (current !== (await read(collection, "mintingType"))) throw new Error("El layout de storage no es el esperado: no se toca la colección");
    const updated = (slot & ~(0xffn << SHIFT)) | (BigInt(mintingType) << SHIFT);
    await test.setStorageAt({ address: collection, index: "0x0", value: toHex(updated, { size: 32 }) });
    if ((await read(collection, "mintingType")) !== mintingType) throw new Error("No se ha podido cambiar el tipo de mint en el fork");
}

/** Pequeño registro de resultados para que el script salga con código 1 si algo falla. */
export function createReport() {
    const results = [];
    return {
        check(name, ok, detail = "") {
            results.push(ok);
            console.log(`${ok ? "OK   " : "FALLO"} ${name}${detail ? ` · ${detail}` : ""}`);
            return ok;
        },
        finish() {
            const failed = results.filter((ok) => !ok).length;
            console.log(failed === 0 ? `\nTODO OK (${results.length} comprobaciones)` : `\nHAY ${failed} FALLOS de ${results.length}`);
            return failed === 0;
        },
    };
}
