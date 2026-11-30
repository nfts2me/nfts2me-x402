// ¿Puede una misma autorización x402 (EIP-3009) producir dos mints, o pagar 1 NFT y recibir 2?
// Prueba en un fork de Base Sepolia contra el forwarder y las colecciones reales.
//
//   node scripts/fork-tests/run.mjs replay
//
// Es la comprobación que se hizo el 2026-11-22 ante un aviso de «un pago, dos NFTs»: no es posible, porque el
// nonce de la autorización se consume en la misma TX que el mint y la colección cobra siempre su precio.
import { RELAYER } from "./config.mjs";
import { FORWARDER_ABI, buildForwarderCall, createReport, sendFromRelayer, setupFork } from "./shared.mjs";

const ctx = await setupFork("base-sepolia");
const { network, pub, test, relayer, payer, read, usdcOf } = ctx;
const report = createReport();

/** Envía dos veces la MISMA llamada en el mismo bloque: el peor caso del «replay antes de que se consuma». */
async function sendTwiceInOneBlock(call) {
    await test.setAutomine(false);
    const nonce = await pub.getTransactionCount({ address: RELAYER, blockTag: "pending" });
    const request = { address: network.forwarder, abi: FORWARDER_ABI, functionName: call.functionName, args: call.args, gas: 900_000n };
    const first = await relayer.writeContract({ ...request, nonce });
    const second = await relayer.writeContract({ ...request, nonce: nonce + 1 });
    await test.mine({ blocks: 1 });
    await test.setAutomine(true);
    return Promise.all([first, second].map((hash) => pub.getTransactionReceipt({ hash })));
}

for (const [label, collection] of [["colección en USDC", network.collections.sequentialUsdc], ["colección en nativo (swap)", network.collections.sequentialNative]]) {
    console.log(`\n-- ${label}`);
    const call = await buildForwarderCall(ctx, collection, 1n, { kind: "sequential" });
    const [nftsBefore, usdcBefore] = [await read(collection, "balanceOf", [payer.address]), await usdcOf(payer.address)];
    const receipts = await sendTwiceInOneBlock(call);
    const minted = (await read(collection, "balanceOf", [payer.address])) - nftsBefore;
    const paid = usdcBefore - (await usdcOf(payer.address));
    report.check(
        "la misma autorización enviada dos veces en un bloque: un solo mint y un solo cobro",
        receipts.filter((receipt) => receipt.status === "success").length === 1 && minted === 1n && paid === call.price,
        `TX1 ${receipts[0].status} · TX2 ${receipts[1].status} · NFTs=${minted} · USDC cobrado=${paid}`,
    );

    const replay = await sendFromRelayer(ctx, collection, call);
    report.check("un tercer envío de la autorización ya usada revierte", replay.outcome.startsWith("revierte") && replay.paid === 0n, replay.outcome);

    // Pagar 1 y pedir 2: se firma el precio de 1 NFT y se cambia la cantidad en la llamada.
    const underpaid = await buildForwarderCall(ctx, collection, 1n, { kind: "sequential" });
    underpaid.args[underpaid.args.length - 1] = 2n;
    const result = await sendFromRelayer(ctx, collection, underpaid);
    report.check("pagar 1 NFT y pedir 2 revierte sin cobrar", result.outcome.startsWith("revierte") && result.paid === 0n && result.minted === 0n, result.outcome);
}

process.exit(report.finish() ? 0 : 1);
