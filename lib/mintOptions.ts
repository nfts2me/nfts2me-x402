import { bytesToHex } from "viem";

/**
 * Qué mint se pide según el tipo de la colección (`mintingType()`) y los parámetros de la URL.
 *
 *   SEQUENTIAL  /x402mint/{chainId}/{colección}/{n}
 *   RANDOM      /x402mint/{chainId}/{colección}/{n}                        (n ≤ 100)
 *   SPECIFY     /x402mint/{chainId}/{colección}/{n}?tokenIds=12,45         (n = nº de IDs, ≤ 100)
 *   CUSTOM_URI  /x402mint/{chainId}/{colección}/1?cid=bafybei…&soulbound=true
 *
 * Todo lo de este fichero es puro (sin RPC) y solo importa de viem, para poder probarlo fuera de Next
 * (`scripts/fork-tests/`).
 */

/** enum MintingType de las colecciones (IN2MCommonStorage). */
export const MINTING_TYPE = {
    SEQUENTIAL: 0,
    RANDOM: 1,
    SPECIFY: 2,
    CUSTOM_URI: 3,
} as const;

/**
 * Máximo de NFTs por pago en colecciones RANDOM y SPECIFY. A diferencia de las secuenciales (721A, mint por
 * lotes), cada NFT se mintea por separado: unas 25.000 gas por NFT (medido en un fork de Base Sepolia,
 * 2026-11-30), que paga la wallet del gateway. 100 NFTs son unos 2,7 M de gas.
 */
export const MAX_NON_SEQUENTIAL_MINT_AMOUNT = 100n;

export type MintRequest =
    | { kind: "sequential" }
    | { kind: "random" }
    | { kind: "specify"; tokenIds: bigint[] }
    | { kind: "customUri"; cidHash: `0x${string}`; soulbound: boolean };

export type MintQueryParams = {
    tokenIds: string | null;
    cid: string | null;
    soulbound: string | null;
};

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

const MINTING_TYPE_NAMES: Record<number, string> = {
    0: "sequential",
    1: "random",
    2: "specify",
    3: "custom URI",
};

export function describeMintingType(mintingType: number): string {
    return MINTING_TYPE_NAMES[mintingType] ?? `type ${mintingType}`;
}

// ---------------------------------------------------------------------------------------------------------
// tokenIds (SPECIFY)
// ---------------------------------------------------------------------------------------------------------

/** Lista de IDs separados por comas: enteros positivos, sin repetir. */
export function parseTokenIdsParam(raw: string): Result<bigint[]> {
    const parts = raw.split(",").map((part) => part.trim());
    if (parts.length === 0 || parts.some((part) => part === "")) {
        return fail(`Invalid "tokenIds": use a comma-separated list of token IDs, e.g. tokenIds=12,45.`);
    }
    const tokenIds: bigint[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
        // uint256 tiene como mucho 78 dígitos decimales; las colecciones usan uint32.
        if (!/^[1-9][0-9]{0,77}$/.test(part)) {
            return fail(`Invalid token ID "${part}" in "tokenIds": token IDs are positive integers.`);
        }
        if (seen.has(part)) {
            return fail(`Token ID ${part} is repeated in "tokenIds".`);
        }
        seen.add(part);
        tokenIds.push(BigInt(part));
    }
    return { ok: true, value: tokenIds };
}

// ---------------------------------------------------------------------------------------------------------
// cid (CUSTOM_URI)
// ---------------------------------------------------------------------------------------------------------

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function decodeBase32(text: string): Uint8Array | null {
    const bytes: number[] = [];
    let buffer = 0;
    let bits = 0;
    for (const char of text) {
        const value = BASE32_ALPHABET.indexOf(char);
        if (value === -1) return null;
        buffer = (buffer << 5) | value;
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((buffer >> bits) & 0xff);
            buffer &= (1 << bits) - 1;
        }
    }
    // Los bits sobrantes tienen que ser relleno a cero.
    if (buffer !== 0) return null;
    return Uint8Array.from(bytes);
}

function decodeBase58(text: string): Uint8Array | null {
    let value = 0n;
    for (const char of text) {
        const digit = BASE58_ALPHABET.indexOf(char);
        if (digit === -1) return null;
        value = value * 58n + BigInt(digit);
    }
    const bytes: number[] = [];
    while (value > 0n) {
        bytes.unshift(Number(value & 0xffn));
        value >>= 8n;
    }
    for (const char of text) {
        if (char !== "1") break;
        bytes.unshift(0);
    }
    return Uint8Array.from(bytes);
}

const CID_HELP =
    'Use the IPFS CID of the token metadata: CIDv0 ("Qm..."), CIDv1 dag-pb sha2-256 ("bafybei...") or its 32-byte sha2-256 digest ("0x...").';

/**
 * Convierte el CID del metadata en el `bytes32` que guarda la colección (`customURICIDHash`): el digest
 * sha2-256. La colección reconstruye la URI como CIDv1 dag-pb (`ipfs://bafybei…`, ver `getIPFSURI` de la
 * factory), así que solo valen los CID con codec dag-pb y sha2-256: CIDv0 (`Qm…`) y CIDv1 `bafybei…`.
 * Un CIDv1 con codec raw (`bafkrei…`) apunta a otro contenido y no se puede representar.
 */
export function parseCidParam(raw: string): Result<`0x${string}`> {
    let cid = raw.trim();
    if (cid.startsWith("ipfs://")) cid = cid.slice("ipfs://".length);
    if (cid === "" || cid.includes("/")) {
        return fail(`Invalid "cid". ${CID_HELP}`);
    }

    // Digest directo.
    if (/^0x[0-9a-fA-F]{64}$/.test(cid)) {
        return { ok: true, value: cid.toLowerCase() as `0x${string}` };
    }

    // CIDv0: base58btc de <0x12 sha2-256><0x20 longitud><digest>.
    if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid)) {
        const bytes = decodeBase58(cid);
        if (!bytes || bytes.length !== 34 || bytes[0] !== 0x12 || bytes[1] !== 0x20) {
            return fail(`Invalid "cid": not a valid CIDv0. ${CID_HELP}`);
        }
        return { ok: true, value: bytesToHex(bytes.slice(2)) };
    }

    // CIDv1 en base32 (prefijo multibase "b"): <0x01 versión><codec><0x12 sha2-256><0x20 longitud><digest>.
    if (/^b[a-z2-7]+$/.test(cid)) {
        const bytes = decodeBase32(cid.slice(1));
        if (!bytes || bytes.length !== 36 || bytes[0] !== 0x01) {
            return fail(`Invalid "cid": not a valid base32 CIDv1 with a sha2-256 digest. ${CID_HELP}`);
        }
        if (bytes[1] !== 0x70) {
            return fail(
                `Unsupported "cid": the collection can only store dag-pb CIDs ("Qm..." or "bafybei..."), and this one uses another codec (for example "bafkrei..." is raw). Add the file to IPFS as dag-pb (CIDv0).`,
            );
        }
        if (bytes[2] !== 0x12 || bytes[3] !== 0x20) {
            return fail(`Unsupported "cid": only sha2-256 CIDs are supported. ${CID_HELP}`);
        }
        return { ok: true, value: bytesToHex(bytes.slice(4)) };
    }

    return fail(`Invalid "cid". ${CID_HELP}`);
}

export function parseSoulboundParam(raw: string | null): Result<boolean> {
    if (raw === null) return { ok: true, value: false };
    const value = raw.trim().toLowerCase();
    if (value === "true" || value === "1") return { ok: true, value: true };
    if (value === "false" || value === "0" || value === "") return { ok: true, value: false };
    return fail(`Invalid "soulbound": use true or false.`);
}

// ---------------------------------------------------------------------------------------------------------
// Petición completa
// ---------------------------------------------------------------------------------------------------------

function rejectParams(params: MintQueryParams, names: (keyof MintQueryParams)[], reason: string): string | undefined {
    const present = names.filter((name) => params[name] !== null);
    if (present.length === 0) return undefined;
    return `"${present.join('", "')}" ${present.length === 1 ? "is" : "are"} not valid here: ${reason}`;
}

/**
 * Valida la petición contra el tipo de mint de la colección y devuelve qué hay que mintear.
 * `mintingType` es `null` si la colección no expone `mintingType()` (contratos v1 o ajenos): se trata como
 * secuencial y, si no mintea, el forwarder revierte.
 */
export function resolveMintRequest(
    mintingType: number | null,
    amount: bigint,
    params: MintQueryParams,
): Result<MintRequest> {
    if (mintingType === null || mintingType === MINTING_TYPE.SEQUENTIAL) {
        const rejected = rejectParams(
            params,
            ["tokenIds", "cid", "soulbound"],
            "this collection uses sequential minting, so only the amount in the URL applies.",
        );
        if (rejected) return fail(rejected);
        return { ok: true, value: { kind: "sequential" } };
    }

    if (mintingType === MINTING_TYPE.RANDOM) {
        const rejected = rejectParams(
            params,
            ["tokenIds", "cid", "soulbound"],
            "this collection uses random minting, so the token IDs are chosen by the collection.",
        );
        if (rejected) return fail(rejected);
        if (amount > MAX_NON_SEQUENTIAL_MINT_AMOUNT) {
            return fail(
                `This collection uses random minting: you can mint up to ${MAX_NON_SEQUENTIAL_MINT_AMOUNT} NFTs per x402 payment.`,
            );
        }
        return { ok: true, value: { kind: "random" } };
    }

    if (mintingType === MINTING_TYPE.SPECIFY) {
        const rejected = rejectParams(params, ["cid", "soulbound"], "this collection uses specify minting.");
        if (rejected) return fail(rejected);
        if (params.tokenIds === null) {
            return fail(
                `This collection uses specify minting: choose the token IDs with the "tokenIds" query parameter, e.g. .../${amount}?tokenIds=${exampleTokenIds(amount)}.`,
            );
        }
        const parsed = parseTokenIdsParam(params.tokenIds);
        if (!parsed.ok) return parsed;
        if (BigInt(parsed.value.length) !== amount) {
            return fail(
                `The amount in the URL (${amount}) does not match the number of token IDs in "tokenIds" (${parsed.value.length}).`,
            );
        }
        if (amount > MAX_NON_SEQUENTIAL_MINT_AMOUNT) {
            return fail(
                `This collection uses specify minting: you can mint up to ${MAX_NON_SEQUENTIAL_MINT_AMOUNT} NFTs per x402 payment.`,
            );
        }
        return { ok: true, value: { kind: "specify", tokenIds: parsed.value } };
    }

    if (mintingType === MINTING_TYPE.CUSTOM_URI) {
        const rejected = rejectParams(params, ["tokenIds"], "this collection uses custom URI minting.");
        if (rejected) return fail(rejected);
        if (amount !== 1n) {
            return fail("This collection uses custom URI minting: only 1 NFT can be minted per x402 payment.");
        }
        if (params.cid === null) {
            return fail(
                `This collection uses custom URI minting: pass the IPFS CID of the token metadata in the "cid" query parameter, e.g. .../1?cid=bafybei... (optionally &soulbound=true).`,
            );
        }
        const cid = parseCidParam(params.cid);
        if (!cid.ok) return cid;
        const soulbound = parseSoulboundParam(params.soulbound);
        if (!soulbound.ok) return soulbound;
        return { ok: true, value: { kind: "customUri", cidHash: cid.value, soulbound: soulbound.value } };
    }

    return fail(
        `This collection uses ${describeMintingType(mintingType)} minting, which x402 does not support.`,
    );
}

function exampleTokenIds(amount: bigint): string {
    const count = amount > 3n ? 3 : Number(amount);
    return Array.from({ length: count }, (_, index) => String(index + 1)).join(",") + (amount > 3n ? ",..." : "");
}
