// Lanza una prueba en fork: arranca anvil contra la red, ejecuta el script y para anvil.
//
//   node scripts/fork-tests/run.mjs forwarders [base-sepolia|polygon|base|all]
//   node scripts/fork-tests/run.mjs replay
//
// Necesita `anvil` (Foundry) en el PATH y Node >= 22.18. Ver README.md de esta carpeta.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ANVIL_PORT, ANVIL_URL, NETWORKS } from "./config.mjs";

const TESTS = {
    forwarders: { script: "forwarders.fork.mjs", networks: Object.keys(NETWORKS) },
    replay: { script: "replay.fork.mjs", networks: ["base-sepolia"] },
};

const [testName, networkArg] = process.argv.slice(2);
const test = TESTS[testName];
if (!test) {
    console.error(`Uso: node scripts/fork-tests/run.mjs <${Object.keys(TESTS).join("|")}> [red|all]`);
    process.exit(2);
}
const networks = !networkArg ? [test.networks[0]] : networkArg === "all" ? test.networks : [networkArg];

async function rpcReady() {
    try {
        const response = await fetch(ANVIL_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] }) });
        return response.ok;
    } catch {
        return false;
    }
}

function run(command, args) {
    return new Promise((resolve) => spawn(command, args, { stdio: "inherit" }).on("exit", (code) => resolve(code ?? 1)));
}

let failed = false;
for (const networkName of networks) {
    const network = NETWORKS[networkName];
    if (!network || !test.networks.includes(networkName)) {
        console.error(`La prueba "${testName}" no tiene la red "${networkName}". Opciones: ${test.networks.join(", ")}`);
        process.exit(2);
    }
    if (await rpcReady()) {
        console.error(`Ya hay algo escuchando en ${ANVIL_URL}. Páralo o usa ANVIL_PORT para otro puerto.`);
        process.exit(2);
    }
    console.log(`\n=== ${testName} · ${networkName} (fork de ${network.forkUrl}) ===`);
    const anvil = spawn("anvil", ["--fork-url", process.env.FORK_URL ?? network.forkUrl, "--port", String(ANVIL_PORT), "--silent"], { stdio: "ignore" });
    anvil.on("error", (error) => { console.error("No se ha podido arrancar anvil (¿está Foundry instalado?):", error.message); process.exit(2); });
    try {
        let ready = false;
        for (let attempt = 0; attempt < 60 && !(ready = await rpcReady()); attempt++) await new Promise((resolve) => setTimeout(resolve, 500));
        if (!ready) throw new Error("anvil no ha respondido a tiempo");
        const script = fileURLToPath(new URL(test.script, import.meta.url));
        const code = await run(process.execPath, ["--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", script, networkName]);
        if (code !== 0) failed = true;
    } finally {
        anvil.kill();
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
}
process.exit(failed ? 1 : 0);
