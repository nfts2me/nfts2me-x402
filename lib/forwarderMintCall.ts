import { encodeFunctionData } from "viem";
import type { MintRequest } from "./mintOptions";

/**
 * Funciones `*Custom` de los forwarders 2206/2207.
 *
 * Cada función de mint del forwarder (`mintWithAuthorization`, `mintWithAuthorizationNative`…) tiene una
 * gemela con el sufijo `Custom` y los MISMOS argumentos más un último `bytes mintCalldata`: la llamada
 * completa que el forwarder envía a la colección en lugar de `mintTo(to, nftAmount)`. El forwarder comprueba
 * después con `balanceOf` que `to` ha recibido `nftAmount` NFTs (`MintNotDelivered` si no).
 *
 * Este fichero solo importa de viem para poder probarlo fuera de Next (forks locales).
 */

type AbiFunctionItem = {
    type: string;
    name?: string;
    inputs?: readonly unknown[];
    [key: string]: unknown;
};

const MINT_CALLDATA_INPUT = { internalType: "bytes", name: "mintCalldata", type: "bytes" } as const;

/** Nombre de la función del forwarder que acepta el calldata del mint. */
export function toCustomFunctionName(functionName: string): string {
    return `${functionName}Custom`;
}

/**
 * Deriva las entradas de ABI de las funciones `*Custom` a partir de las de las funciones normales, para no
 * mantener dos copias de cada firma: mismo orden de argumentos y `bytes mintCalldata` al final.
 */
export function withCustomMintFunctions<T extends readonly AbiFunctionItem[]>(abi: T): AbiFunctionItem[] {
    const customFunctions = abi
        .filter((item) => item.type === "function" && item.name?.startsWith("mintWithAuthorization"))
        .map((item) => ({
            ...item,
            name: toCustomFunctionName(item.name as string),
            inputs: [...(item.inputs ?? []), MINT_CALLDATA_INPUT],
        }));
    return [...abi, ...customFunctions];
}

/** Funciones de mint de las colecciones no secuenciales (N2MERC721NS). */
const COLLECTION_MINT_ABI = [
    {
        inputs: [
            { internalType: "address", name: "to", type: "address" },
            { internalType: "uint256", name: "amount", type: "uint256" },
        ],
        name: "mintRandomTo",
        outputs: [],
        stateMutability: "payable",
        type: "function",
    },
    {
        inputs: [
            { internalType: "address", name: "to", type: "address" },
            { internalType: "uint256[]", name: "tokenIds", type: "uint256[]" },
        ],
        name: "mintSpecifyTo",
        outputs: [],
        stateMutability: "payable",
        type: "function",
    },
    {
        inputs: [
            { internalType: "address", name: "to", type: "address" },
            { internalType: "bytes32", name: "customURICIDHash", type: "bytes32" },
            { internalType: "bool", name: "soulbound", type: "bool" },
        ],
        name: "mintCustomURITo",
        outputs: [],
        stateMutability: "payable",
        type: "function",
    },
] as const;

/**
 * Calldata del mint que el forwarder envía a la colección con las funciones `*Custom`.
 * Devuelve `null` en las secuenciales: se usan las funciones normales del forwarder, que llaman a `mintTo`.
 *
 * - random:    `mintRandomTo(to, amount)`
 * - specify:   `mintSpecifyTo(to, tokenIds)` (`amount` tiene que ser el número de IDs)
 * - customUri: `mintCustomURITo(to, cidHash, soulbound)` (siempre 1 NFT)
 */
export function encodeMintCalldata(mint: MintRequest, to: `0x${string}`, amount: bigint): `0x${string}` | null {
    switch (mint.kind) {
        case "sequential":
            return null;
        case "random":
            return encodeFunctionData({ abi: COLLECTION_MINT_ABI, functionName: "mintRandomTo", args: [to, amount] });
        case "specify":
            if (BigInt(mint.tokenIds.length) !== amount) {
                throw new Error("Token IDs do not match the mint amount");
            }
            return encodeFunctionData({ abi: COLLECTION_MINT_ABI, functionName: "mintSpecifyTo", args: [to, mint.tokenIds] });
        case "customUri":
            if (amount !== 1n) {
                throw new Error("Custom URI mints are limited to 1 NFT");
            }
            return encodeFunctionData({
                abi: COLLECTION_MINT_ABI,
                functionName: "mintCustomURITo",
                args: [to, mint.cidHash, mint.soulbound],
            });
    }
}
