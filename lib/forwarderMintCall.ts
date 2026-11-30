import { encodeFunctionData } from "viem";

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

const RANDOM_MINT_ABI = [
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
] as const;

/** Calldata de `mintRandomTo(to, amount)`: el mint de las colecciones de mint aleatorio (N2MERC721NS, RANDOM). */
export function encodeRandomMintCalldata(to: `0x${string}`, amount: bigint): `0x${string}` {
    return encodeFunctionData({ abi: RANDOM_MINT_ABI, functionName: "mintRandomTo", args: [to, amount] });
}
