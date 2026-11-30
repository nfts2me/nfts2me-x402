// Pruebas sin fork de la lógica pura del gateway: validación de la petición de mint (lib/mintOptions.ts),
// calldata de las funciones *Custom (lib/forwarderMintCall.ts) y recuento de mints del recibo (lib/mintReceipt.ts).
//
//   pnpm test:unit      (o: node scripts/fork-tests/unit.test.mjs)
//
// Solo usa la red para una comprobación opcional: que la conversión CID ↔ bytes32 coincide con la de la
// factory desplegada (getIPFSURI). Si no hay red, esa comprobación se omite.
import { bytesToHex, createPublicClient, hexToBytes, http, pad, parseAbi, toEventSelector, toFunctionSelector, zeroAddress } from "viem";
import { baseSepolia } from "viem/chains";
import { encodeMintCalldata, toCustomFunctionName, withCustomMintFunctions } from "../../lib/forwarderMintCall.ts";
import { MAX_NON_SEQUENTIAL_MINT_AMOUNT, parseCidParam, parseSoulboundParam, parseTokenIdsParam, resolveMintRequest } from "../../lib/mintOptions.ts";
import { countErc721MintsTo } from "../../lib/mintReceipt.ts";

let failed = 0, total = 0;
function check(name, ok, detail = "") {
    total++;
    if (!ok) failed++;
    if (!ok || process.env.VERBOSE) console.log(`${ok ? "OK   " : "FALLO"} ${name}${detail ? ` · ${detail}` : ""}`);
}
const section = (title) => console.log(`-- ${title}`);

// Codificadores independientes de los decodificadores del gateway, para probar ida y vuelta.
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567", BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base32(bytes) {
    let bits = "";
    for (const byte of bytes) bits += byte.toString(2).padStart(8, "0");
    let out = "";
    for (let i = 0; i < bits.length; i += 5) out += BASE32[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
    return out;
}
function base58(bytes) {
    let value = BigInt(bytesToHex(bytes)), out = "";
    while (value > 0n) { out = BASE58[Number(value % 58n)] + out; value /= 58n; }
    for (const byte of bytes) { if (byte !== 0) break; out = "1" + out; }
    return out;
}
const cidV1 = (digest, codec = 0x70) => "b" + base32(Uint8Array.from([0x01, codec, 0x12, 0x20, ...hexToBytes(digest)]));
const cidV0 = (digest) => base58(Uint8Array.from([0x12, 0x20, ...hexToBytes(digest)]));
const randomDigest = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

section("tokenIds");
check("lista simple", JSON.stringify(parseTokenIdsParam("12,45").value?.map(String)) === '["12","45"]');
check("admite espacios", parseTokenIdsParam(" 12 , 45 ").ok);
for (const bad of ["", "12,,45", "0", "12,12", "1.5", "abc", "-3", "12,", "0x10", "01"]) check(`rechaza "${bad}"`, !parseTokenIdsParam(bad).ok);

section("cid");
const KNOWN_V1 = "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354", KNOWN_V0 = "QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn";
const known = parseCidParam(KNOWN_V1);
check("CIDv1 conocido", known.ok);
check("CIDv0 y CIDv1 del mismo contenido dan el mismo digest", parseCidParam(KNOWN_V0).value === known.value, `${known.value}`);
check("admite el prefijo ipfs://", parseCidParam(`ipfs://${KNOWN_V1}`).value === known.value);
check("admite el digest 0x", parseCidParam(known.value).value === known.value && parseCidParam(known.value.toUpperCase().replace("0X", "0x")).value === known.value);
let roundTrips = true;
for (let i = 0; i < 200; i++) {
    const digest = randomDigest();
    if (parseCidParam(cidV1(digest)).value !== digest || parseCidParam(cidV0(digest)).value !== digest) roundTrips = false;
}
check("ida y vuelta de 200 digests aleatorios (CIDv1 y CIDv0)", roundTrips);
const raw = parseCidParam(cidV1(randomDigest(), 0x55));
check("rechaza un CIDv1 con codec raw (bafkrei…) y lo explica", !raw.ok && raw.error.includes("dag-pb"), raw.error);
for (const bad of ["", "hola", "Qm123", KNOWN_V1.toUpperCase(), `${KNOWN_V1}/metadata.json`, "0x1234", KNOWN_V1.slice(0, -1), `${KNOWN_V0}x`]) check(`rechaza "${bad.slice(0, 24)}"`, !parseCidParam(bad).ok);

section("soulbound");
check("por defecto false", parseSoulboundParam(null).value === false);
check("true y 1", parseSoulboundParam("true").value === true && parseSoulboundParam("1").value === true && parseSoulboundParam("TRUE").value === true);
check("false y 0", parseSoulboundParam("false").value === false && parseSoulboundParam("0").value === false);
check("rechaza otros valores", !parseSoulboundParam("yes").ok);

section("resolveMintRequest");
const none = { tokenIds: null, cid: null, soulbound: null };
const resolve = (type, amount, query = {}) => resolveMintRequest(type, amount, { ...none, ...query });
check("secuencial", resolve(0, 5n).value?.kind === "sequential");
check("tipo ilegible (v1 o ajeno) se trata como secuencial", resolve(null, 5n).value?.kind === "sequential");
check("secuencial sin límite de cantidad", resolve(0, 999_999n).ok);
check("secuencial rechaza tokenIds, cid y soulbound", !resolve(0, 1n, { tokenIds: "1" }).ok && !resolve(0, 1n, { cid: KNOWN_V1 }).ok && !resolve(null, 1n, { soulbound: "true" }).ok);
check("random", resolve(1, MAX_NON_SEQUENTIAL_MINT_AMOUNT).value?.kind === "random");
check("random por encima del límite", !resolve(1, MAX_NON_SEQUENTIAL_MINT_AMOUNT + 1n).ok);
check("random rechaza tokenIds", !resolve(1, 1n, { tokenIds: "1" }).ok);
check("specify", JSON.stringify(resolve(2, 2n, { tokenIds: "12,45" }).value?.tokenIds.map(String)) === '["12","45"]');
check("specify sin tokenIds explica cómo pedirlo", !resolve(2, 2n).ok && resolve(2, 2n).error.includes("tokenIds="));
check("specify: la cantidad tiene que coincidir con los IDs", !resolve(2, 3n, { tokenIds: "12,45" }).ok && !resolve(2, 1n, { tokenIds: "12,45" }).ok);
const manyIds = Array.from({ length: Number(MAX_NON_SEQUENTIAL_MINT_AMOUNT) + 1 }, (_, i) => i + 1).join(",");
check("specify por encima del límite", !resolve(2, MAX_NON_SEQUENTIAL_MINT_AMOUNT + 1n, { tokenIds: manyIds }).ok);
check("specify rechaza cid", !resolve(2, 1n, { tokenIds: "1", cid: KNOWN_V1 }).ok);
const custom = resolve(3, 1n, { cid: KNOWN_V0, soulbound: "true" });
check("custom URI", custom.value?.kind === "customUri" && custom.value.cidHash === known.value && custom.value.soulbound === true);
check("custom URI sin soulbound es transferible", resolve(3, 1n, { cid: KNOWN_V1 }).value?.soulbound === false);
check("custom URI: solo 1 NFT", !resolve(3, 2n, { cid: KNOWN_V1 }).ok);
check("custom URI exige cid", !resolve(3, 1n).ok && !resolve(3, 1n, { cid: "nope" }).ok);
check("custom URI rechaza tokenIds", !resolve(3, 1n, { cid: KNOWN_V1, tokenIds: "1" }).ok);
check("tipo desconocido", !resolve(4, 1n).ok && !resolve(9, 1n).ok);

section("calldata de las funciones *Custom");
const TO = "0x00000000000000000000000000000000000000aa";
check("secuencial: sin calldata (funciones normales)", encodeMintCalldata({ kind: "sequential" }, TO, 3n) === null);
check("random: mintRandomTo(address,uint256)", encodeMintCalldata({ kind: "random" }, TO, 3n).startsWith(toFunctionSelector("mintRandomTo(address,uint256)")));
check("specify: mintSpecifyTo(address,uint256[])", encodeMintCalldata({ kind: "specify", tokenIds: [4n, 5n] }, TO, 2n).startsWith(toFunctionSelector("mintSpecifyTo(address,uint256[])")));
check("custom URI: mintCustomURITo(address,bytes32,bool)", encodeMintCalldata({ kind: "customUri", cidHash: known.value, soulbound: true }, TO, 1n).startsWith(toFunctionSelector("mintCustomURITo(address,bytes32,bool)")));
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
check("specify: no codifica si la cantidad no coincide", throws(() => encodeMintCalldata({ kind: "specify", tokenIds: [4n] }, TO, 2n)));
check("custom URI: no codifica más de 1 NFT", throws(() => encodeMintCalldata({ kind: "customUri", cidHash: known.value, soulbound: false }, TO, 2n)));
const derived = withCustomMintFunctions([{ type: "function", name: "mintWithAuthorization", inputs: [{ name: "a", type: "address" }] }, { type: "function", name: "quoteUSDCForNative", inputs: [] }, { type: "error", name: "MintNotDelivered", inputs: [] }]);
const customItem = derived.find((item) => item.name === toCustomFunctionName("mintWithAuthorization"));
check("deriva la función Custom con bytes al final y no toca el resto", derived.length === 4 && customItem.inputs.length === 2 && customItem.inputs[1].type === "bytes" && !derived.some((item) => item.name === "quoteUSDCForNativeCustom"));

section("recuento de mints del recibo");
const COLLECTION = "0x00000000000000000000000000000000000000c0", OTHER = "0x00000000000000000000000000000000000000c1";
const transfer = toEventSelector("Transfer(address,address,uint256)"), topic = (address) => pad(address, { size: 32 });
const mintLog = (address, to, id) => ({ address, topics: [transfer, topic(zeroAddress), topic(to), pad(`0x${id.toString(16)}`, { size: 32 })] });
const logs = [
    mintLog(COLLECTION, TO, 1), mintLog(COLLECTION, TO, 2),
    mintLog(OTHER, TO, 3), // otra colección
    mintLog(COLLECTION, OTHER, 4), // otro destinatario
    { address: COLLECTION, topics: [transfer, topic(OTHER), topic(TO), pad("0x05", { size: 32 })] }, // transferencia, no mint
    { address: COLLECTION, topics: [transfer, topic(zeroAddress), topic(TO)] }, // ERC-20: 3 topics
];
check("cuenta solo los mints ERC-721 de la colección al destinatario", countErc721MintsTo(logs, COLLECTION, TO) === 2);
check("no distingue mayúsculas en las direcciones", countErc721MintsTo(logs, COLLECTION.toUpperCase().replace("0X", "0x"), TO) === 2);

section("CID contra la factory desplegada (necesita red)");
try {
    const pub = createPublicClient({ chain: baseSepolia, transport: http() });
    const digest = randomDigest();
    const uri = await pub.readContract({ address: "0x00000000001594C61dD8a6804da9AB58eD2483ce", abi: parseAbi(["function getIPFSURI(bytes32) pure returns (string)"]), functionName: "getIPFSURI", args: [digest] });
    check("la factory construye el mismo CID que se le pasa al gateway", uri === `ipfs://${cidV1(digest)}` && parseCidParam(uri).value === digest, uri);
} catch (error) {
    console.log(`OMITIDO (sin red): ${error.shortMessage ?? error.message}`);
}

console.log(failed === 0 ? `\nTODO OK (${total} comprobaciones)` : `\nHAY ${failed} FALLOS de ${total}`);
process.exit(failed === 0 ? 0 : 1);
