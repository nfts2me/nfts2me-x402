// Lista las colecciones NFTs2Me de Base Sepolia por tipo de mint, para elegir colecciones de prueba.
// Solo lecturas: saca las colecciones de la factory (Blockscout) y lee su tipo, tamaño y precio.
//
//   node scripts/fork-tests/find-collections.mjs [todas]
//
// Por defecto solo muestra las no secuenciales. Blockscout de Base y Polygon mainnet bloquea las peticiones
// automáticas (Cloudflare), así que solo sirve para Base Sepolia.
import { createPublicClient, getAddress, http, parseAbi, zeroAddress } from "viem";
import { baseSepolia } from "viem/chains";
import { NETWORKS } from "./config.mjs";

const FACTORY = "0x00000000001594C61dD8a6804da9AB58eD2483ce";
const TYPES = ["SEQUENTIAL", "RANDOM", "SPECIFY", "CUSTOM_URI"];
const showAll = process.argv[2] === "todas";
const pub = createPublicClient({ chain: baseSepolia, transport: http() });
const abi = parseAbi([
    "function mintingType() view returns (uint8)", "function erc20PaymentAddress() view returns (address)", "function totalSupply() view returns (uint256)",
    "function collectionSize() view returns (uint256)", "function mintFee(uint256) view returns (uint256)", "function n2mVersion() view returns (uint256)",
]);

// Cada colección es un NFT de la factory cuyo tokenId es la dirección de la colección.
const collections = [];
let params = null;
do {
    const query = params ? "?" + new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])) : "";
    const page = await (await fetch(`https://base-sepolia.blockscout.com/api/v2/tokens/${FACTORY}/instances${query}`)).json();
    collections.push(...(page.items ?? []).map((item) => getAddress("0x" + BigInt(item.id).toString(16).padStart(40, "0"))));
    params = page.next_page_params;
} while (params && collections.length < 2000);

const FIELDS = ["mintingType", "erc20PaymentAddress", "totalSupply", "collectionSize", "n2mVersion"];
const results = await pub.multicall({ allowFailure: true, contracts: collections.flatMap((address) => FIELDS.map((functionName) => ({ address, abi, functionName }))) });
const count = {};
console.log(`${collections.length} colecciones en la factory de Base Sepolia`);
for (const [index, address] of collections.entries()) {
    const [type, erc20, supply, size, version] = results.slice(index * FIELDS.length, (index + 1) * FIELDS.length).map((result) => result.result);
    const typeName = type === undefined ? "sin mintingType()" : TYPES[type] ?? `tipo ${type}`;
    count[typeName] = (count[typeName] ?? 0) + 1;
    if (!showAll && (type === undefined || type === 0)) continue;
    const payment = erc20 === zeroAddress ? "nativo" : erc20 === NETWORKS["base-sepolia"].usdc ? "USDC" : `otro token (${erc20})`;
    const fee = await pub.readContract({ address, abi, functionName: "mintFee", args: [1n] }).catch(() => "?");
    console.log(`${address} ${typeName.padEnd(10)} v${version} · ${supply}/${size === 0n ? "∞" : size} minteados · pago en ${payment} · mintFee(1)=${fee}`);
}
console.log("Por tipo:", count);
