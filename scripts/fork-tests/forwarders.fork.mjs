// Prueba los forwarders DESPLEGADOS (direcciones reales) en un fork local de una red, construyendo cada
// llamada como el handler del gateway: mismas funciones, misma fórmula de precio y los mismos helpers para
// las colecciones no secuenciales (lib/mintOptions.ts y lib/forwarderMintCall.ts).
//
//   node scripts/fork-tests/run.mjs forwarders base-sepolia   (también polygon y base)
//
// En Base Sepolia cubre además RANDOM, SPECIFY y CUSTOM_URI. De SPECIFY y CUSTOM_URI no hay colección con
// mint abierto en la testnet, así que SOLO EN EL FORK se cambia el tipo de una colección RANDOM
// (setMintingTypeOnFork): el código que se ejecuta es el de la implementación real desplegada.
import { resolveMintRequest } from "../../lib/mintOptions.ts";
import { COLLECTION_ABI, buildForwarderCall, createReport, sendFromRelayer, setMintingTypeOnFork, setupFork } from "./shared.mjs";

const networkName = process.argv[2] ?? "base-sepolia";
const ctx = await setupFork(networkName);
const { network, payer, read } = ctx;
const report = createReport();

/**
 * Pasa la petición por la validación del gateway y la ejecuta en el forwarder.
 * `expect`: "minted" (mintea y cobra el precio exacto), "reverted" (la TX revierte sin cobrar) o
 * "rejected" (la validación del gateway la rechaza antes de llegar al forwarder).
 */
async function mint(label, collection, amount, query = {}, expect = "minted") {
    const mintingType = await read(collection, "mintingType").catch(() => null);
    const resolved = resolveMintRequest(mintingType, amount, { tokenIds: null, cid: null, soulbound: null, ...query });
    if (expect === "rejected") return report.check(label, !resolved.ok, resolved.ok ? "el gateway la aceptaría" : resolved.error);
    if (!resolved.ok) return report.check(label, false, `el gateway la rechazaría: ${resolved.error}`);
    const call = await buildForwarderCall(ctx, collection, amount, resolved.value);
    const result = await sendFromRelayer(ctx, collection, call);
    const detail = `${call.functionName} x${amount}: ${result.outcome}${result.gasUsed ? ` gas=${result.gasUsed}` : ""} · NFTs=${result.minted} · USDC cobrado=${result.paid} (precio ${call.price})`;
    const ok = expect === "minted"
        ? result.outcome === "success" && result.minted === amount && result.paid === call.price && result.mintLogs === Number(amount)
        : result.outcome.startsWith("revierte") && result.minted === 0n && result.paid === 0n;
    report.check(label, ok, detail);
    return result;
}

const c = network.collections;
console.log("\n-- Secuenciales");
if (c.sequentialUsdc) await mint("secuencial en USDC", c.sequentialUsdc, 2n);
await mint("secuencial en nativo (swap)", c.sequentialNative, 1n);
await mint("secuencial en nativo (swap), varios", c.sequentialNative, 3n);

if (networkName === "base-sepolia") {
    console.log("\n-- RANDOM (colecciones reales)");
    // Con la función normal (mintTo) el forwarder tiene que revertir sin cobrar: se fuerza una petición secuencial.
    {
        const call = await buildForwarderCall(ctx, c.random, 1n, { kind: "sequential" });
        const result = await sendFromRelayer(ctx, c.random, call);
        report.check("RANDOM con mintTo revierte sin cobrar", result.outcome.includes("MintNotDelivered") && result.paid === 0n && result.minted === 0n, result.outcome);
    }
    await mint("RANDOM x1", c.random, 1n);
    await mint("RANDOM x10", c.random, 10n);
    await mint("RANDOM en colección pequeña x2", c.randomSmall, 2n);

    console.log("\n-- SPECIFY (colección RANDOM cambiada a SPECIFY solo en el fork)");
    await setMintingTypeOnFork(ctx, c.random, 2);
    const size = await read(c.random, "collectionSize");
    const free = [];
    for (let id = 1n; id <= size && free.length < 3; id++) {
        try { await read(c.random, "ownerOf", [id]); } catch { free.push(id); }
    }
    console.log(`   IDs libres elegidos: ${free.join(", ")} (tamaño ${size})`);
    await mint("SPECIFY x3 con IDs elegidos", c.random, 3n, { tokenIds: free.join(",") });
    const owners = await Promise.all(free.map((id) => read(c.random, "ownerOf", [id])));
    report.check("los IDs elegidos son ahora del pagador", owners.every((owner) => owner === payer.address));
    await mint("SPECIFY repitiendo IDs ya minteados revierte sin cobrar", c.random, 3n, { tokenIds: free.join(",") }, "reverted");
    await mint("SPECIFY con un ID fuera de la colección revierte sin cobrar", c.random, 1n, { tokenIds: String(size + 1n) }, "reverted");

    console.log("\n-- CUSTOM_URI (colección RANDOM cambiada a CUSTOM_URI solo en el fork)");
    await setMintingTypeOnFork(ctx, c.randomSmall, 3);
    // El mismo contenido en sus dos formas: CIDv1 dag-pb y CIDv0. La colección guarda el digest y devuelve el CIDv1.
    const CID_V1 = "bafybeiczsscdsbs7ffqz55asqdf3smv6klcw3gofszvwlyarci47bgf354";
    const CID_V0 = "QmUNLLsPACCz1vLxQVkXqqLX5R1X345qqfHbsf67hvA3Nn";
    for (const [label, cid, soulbound] of [["CIDv1, transferible", CID_V1, "false"], ["CIDv0, soulbound", CID_V0, "true"]]) {
        const result = await mint(`CUSTOM_URI x1 (${label})`, c.randomSmall, 1n, { cid, soulbound });
        const tokenId = BigInt(result.receipt?.logs.find((log) => log.address.toLowerCase() === c.randomSmall.toLowerCase() && log.topics.length === 4)?.topics[3] ?? 0);
        const tokenURI = await read(c.randomSmall, "tokenURI", [tokenId]);
        report.check(`  tokenURI del token ${tokenId} es el CID pedido`, tokenURI === `ipfs://${CID_V1}`, tokenURI);
        let transferible = true;
        try {
            await ctx.pub.simulateContract({ address: c.randomSmall, abi: COLLECTION_ABI, functionName: "transferFrom", args: [payer.address, "0x000000000000000000000000000000000000dEaD", tokenId], account: payer.address });
        } catch { transferible = false; }
        report.check(`  el token ${tokenId} ${soulbound === "true" ? "NO se puede transferir (soulbound)" : "se puede transferir"}`, transferible === (soulbound !== "true"));
    }
    await mint("CUSTOM_URI con 2 NFTs: la rechaza la validación del gateway", c.randomSmall, 2n, { cid: CID_V1 }, "rejected");
    await mint("CUSTOM_URI sin cid: la rechaza la validación del gateway", c.randomSmall, 1n, {}, "rejected");
}

process.exit(report.finish() ? 0 : 1);
