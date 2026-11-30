import { createPublicClient } from "viem";
import {
    USDC_ADDRESSES,
    WETH_USDC_POOLS,
    MULTICALL3_ADDRESSES,
    FORWARDER_CONTRACT_ADDRESSES,
    isNativeUsdcChain,
    NATIVE_USDC_QUOTE_FOR_ONE,
} from "./networks";

export const ABI_CHECKS = [
    { inputs: [], name: "protocolFee", outputs: [{ type: "uint256" }], type: "function", stateMutability: "view" },
    { inputs: [], name: "erc20PaymentAddress", outputs: [{ type: "address" }], type: "function", stateMutability: "view" },
    { inputs: [{ type: "uint256", name: "amount" }], name: "mintFee", outputs: [{ type: "uint256" }], type: "function", stateMutability: "view" },
    // v1 contracts expose mintPrice() (per unit) instead of mintFee(amount)
    { inputs: [], name: "mintPrice", outputs: [{ type: "uint256" }], type: "function", stateMutability: "view" },
    { inputs: [], name: "name", outputs: [{ type: "string" }], type: "function", stateMutability: "view" },
    // enum MintingType de las colecciones: 0 SEQUENTIAL, 1 RANDOM, 2 SPECIFY, 3 CUSTOM_URI.
    { inputs: [], name: "mintingType", outputs: [{ type: "uint8" }], type: "function", stateMutability: "view" },
] as const;

/**
 * Tipos de mint que soporta x402.
 *
 * - SEQUENTIAL: el forwarder llama a `mintTo(address,uint256)`, que solo existe en estas colecciones.
 * - RANDOM: el handler usa las funciones `*Custom` del forwarder con `mintRandomTo(address,uint256)`.
 * - SPECIFY y CUSTOM_URI no se soportan: necesitan datos que la URL no lleva (IDs, CID del metadata).
 *
 * En una colección no secuencial, `mintTo` cae en el `fallback`, que devuelve éxito sin mintear. Con los
 * forwarders 2204/2205 se cobraba sin entregar el NFT; desde 2206/2207 el forwarder revierte
 * (`MintNotDelivered`). Los tipos no soportados se rechazan antes, para no pedir una firma que va a fallar.
 */
export const SEQUENTIAL_MINTING_TYPE = 0;
export const RANDOM_MINTING_TYPE = 1;

export function isSupportedMintingType(mintingType: number): boolean {
    return mintingType === SEQUENTIAL_MINTING_TYPE || mintingType === RANDOM_MINTING_TYPE;
}

/**
 * Máximo de NFTs por petición en colecciones RANDOM. A diferencia de las secuenciales (721A, mint por lotes),
 * cada NFT se mintea por separado: unas 25.000 gas por NFT (medido en un fork de Base Sepolia, 2026-11-30),
 * que paga la wallet del gateway. 100 NFTs son unos 2,7 M de gas.
 */
export const MAX_RANDOM_MINT_AMOUNT = 100n;

export function randomMintAmountLimitMessage(): string {
    return `This collection uses random minting: you can mint up to ${MAX_RANDOM_MINT_AMOUNT} NFTs per x402 payment.`;
}

const MINTING_TYPE_NAMES: Record<number, string> = {
    0: "sequential",
    1: "random",
    2: "specify",
    3: "custom URI",
};

export function describeMintingType(mintingType: number): string {
    return MINTING_TYPE_NAMES[mintingType] ?? `type ${mintingType}`;
}

export function unsupportedMintingTypeMessage(mintingType: number): string {
    return `This collection uses ${describeMintingType(mintingType)} minting, which x402 does not support yet. Only collections with sequential or random minting can be minted through x402.`;
}

type MulticallResult<T> =
    | { status: "success"; result: T }
    | { status: "failure"; error: Error };

/** Prefer v2 mintFee(amount); fall back to v1 mintPrice() * amount. */
function resolveMintFee(
    mintFeeResult: MulticallResult<bigint>,
    mintPriceResult: MulticallResult<bigint>,
    amount: bigint,
): bigint {
    if (mintFeeResult.status === "success") {
        return mintFeeResult.result;
    }
    if (mintPriceResult.status === "success") {
        return mintPriceResult.result * amount;
    }
    throw new Error("Failed to read mintFee/mintPrice via multicall");
}

export const ERC20_ALLOWANCE_ABI = [
    {
        name: "allowance",
        type: "function",
        stateMutability: "view",
        inputs: [
            { name: "owner", type: "address" },
            { name: "spender", type: "address" },
        ],
        outputs: [{ name: "", type: "uint256" }],
    },
] as const;

function getMulticallAddress(chainId: number): `0x${string}` {
    const [multicallAddress] = MULTICALL3_ADDRESSES[chainId] ?? [];
    if (!multicallAddress) {
        throw new Error(`Multicall3 address not found for chain ${chainId}`);
    }
    return multicallAddress;
}

export function getUsdcAddress(chainId: number): `0x${string}` {
    const usdcAddress = USDC_ADDRESSES[chainId];
    if (!usdcAddress) {
        throw new Error(`USDC address not found for chain ${chainId}`);
    }
    return usdcAddress;
}

export function getWETHUSDCPoolAddress(chainId: number): `0x${string}` {
    const poolAddress = WETH_USDC_POOLS[chainId];
    if (!poolAddress) {
        throw new Error(`WETH/USDC pool address not found for chain ${chainId}`);
    }
    return poolAddress;
}

export function getQuoteUsdcForOneNative(chainId: number): bigint | undefined {
    if (isNativeUsdcChain(chainId)) return NATIVE_USDC_QUOTE_FOR_ONE;
    return undefined;
}

export function validateMintPaymentConfiguration(chainId: number, protocolFee: bigint, erc20PaymentAddress: `0x${string}`) {
    const usdcAddress = getUsdcAddress(chainId);

    if (protocolFee !== 0n) {
        throw new Error("Protocol fee is not zero");
    }
    if (erc20PaymentAddress !== usdcAddress) {
        throw new Error("ERC20 payment address is not USDC");
    }

    return usdcAddress;
}

export async function readMintContractDataWithMulticall(
    publicClient: ReturnType<typeof createPublicClient>,
    chainId: number,
    contractAddress: `0x${string}`,
    amount: bigint,
) {
    console.log("Llamada a readMintContractDataWithMulticall con valores: ", { chainId, contractAddress, amount: amount.toString() });
    const multicallAddress = getMulticallAddress(chainId);
    const nativeUsdcQuote = getQuoteUsdcForOneNative(chainId);
    const poolAddress = nativeUsdcQuote === undefined ? getWETHUSDCPoolAddress(chainId) : undefined;
    const forwarderAddress = FORWARDER_CONTRACT_ADDRESSES[chainId];
    if (!forwarderAddress && nativeUsdcQuote === undefined) {
        throw new Error(`Forwarder contract address not configured for chainId: ${chainId}`);
    }

    const quoteAbi = [{
        "inputs": [
            { "internalType": "address", "name": "pool", "type": "address" },
            { "internalType": "uint256", "name": "nativeAmount", "type": "uint256" }
        ],
        "name": "quoteUSDCForNative",
        "outputs": [{ "internalType": "uint256", "name": "usdcAmount", "type": "uint256" }],
        "stateMutability": "view",
        "type": "function"
    }] as const;

    const collectionResults = await publicClient.multicall({
        multicallAddress,
        allowFailure: true,
        contracts: [
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "protocolFee",
            },
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "erc20PaymentAddress",
            },
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "mintFee",
                args: [amount],
            },
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "mintPrice",
            },
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "mintingType",
            },
        ],
    });

    const [
        protocolFeeResult,
        erc20PaymentAddressResult,
        mintFeeResult,
        mintPriceResult,
        mintingTypeResult,
    ] = collectionResults;

    // v1 contracts may not have protocolFee; treat a revert as 0
    const protocolFee = protocolFeeResult.status === "success" ? protocolFeeResult.result : 0n;
    const mintFee = resolveMintFee(mintFeeResult, mintPriceResult, amount);

    if (erc20PaymentAddressResult.status !== "success") {
        throw new Error("Failed to read erc20PaymentAddress via multicall");
    }

    let quoteForOneEth: bigint;
    if (nativeUsdcQuote !== undefined) {
        quoteForOneEth = nativeUsdcQuote;
    } else if (forwarderAddress && poolAddress) {
        quoteForOneEth = await publicClient.readContract({
            address: forwarderAddress,
            abi: quoteAbi,
            functionName: "quoteUSDCForNative",
            args: [poolAddress, 10n ** 18n],
        });
    } else {
        throw new Error("Failed to read quoteUSDCForNative via multicall");
    }

    // undefined si la colección no expone mintingType() (contratos v1 o ajenos): no se puede saber.
    const mintingType = mintingTypeResult.status === "success" ? Number(mintingTypeResult.result) : undefined;

    return {
        protocolFee,
        erc20PaymentAddress: erc20PaymentAddressResult.result,
        mintFee,
        quoteForOneEth,
        mintingType,
    };
}

// El allowance es optimistic en el sentido de que suponemos que siempre va a ser USDC. Si no, abajo se soluciona.
export async function readMintContractDataWithOptimisticAllowance(
    publicClient: ReturnType<typeof createPublicClient>,
    chainId: number,
    contractAddress: `0x${string}`,
    amount: bigint,
    owner: `0x${string}`,
    spender: `0x${string}`,
) {
    const multicallAddress = getMulticallAddress(chainId);
    const optimisticTokenAddress = getUsdcAddress(chainId);

    const results = await publicClient.multicall({
        multicallAddress,
        allowFailure: true,
        contracts: [
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "protocolFee",
            },
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "erc20PaymentAddress",
            },
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "mintFee",
                args: [amount],
            },
            {
                address: contractAddress,
                abi: ABI_CHECKS,
                functionName: "mintPrice",
            },
            {
                address: optimisticTokenAddress,
                abi: ERC20_ALLOWANCE_ABI,
                functionName: "allowance",
                args: [owner, spender],
            },
        ],
    });

    const [
        protocolFeeResult,
        erc20PaymentAddressResult,
        mintFeeResult,
        mintPriceResult,
        allowanceResult,
    ] = results;

    // v1 contracts may not have protocolFee; treat a revert as 0
    const protocolFee = protocolFeeResult.status === "success" ? protocolFeeResult.result : 0n;
    const mintFee = resolveMintFee(mintFeeResult, mintPriceResult, amount);

    if (erc20PaymentAddressResult.status !== "success") {
        throw new Error("Failed to read erc20PaymentAddress via multicall");
    }

    const allowance = allowanceResult.status === "success" ? allowanceResult.result : undefined;

    return {
        protocolFee,
        erc20PaymentAddress: erc20PaymentAddressResult.result,
        mintFee,
        optimisticAllowanceTokenAddress: optimisticTokenAddress,
        optimisticAllowance: allowance,
    };
}
