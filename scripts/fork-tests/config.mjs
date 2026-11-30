// Configuración de las pruebas en fork: redes, direcciones y colecciones de prueba.
// Sin imports del proyecto, para que la pueda cargar el lanzador (run.mjs) sin "type stripping".
import { base, baseSepolia, polygon } from "viem/chains";

export const ANVIL_PORT = Number(process.env.ANVIL_PORT ?? 8546);
export const ANVIL_URL = `http://127.0.0.1:${ANVIL_PORT}`;

/** Wallet del gateway (dirección pública de PRIVATE_KEY). En el fork se suplanta: no hace falta la clave. */
export const RELAYER = "0x4F824A195b83084e9380d97541d2160F965BaaCd";

// Mantener a mano igual que lib/networks.ts (FORWARDER_CONTRACT_ADDRESSES, USDC_ADDRESSES, WETH_USDC_POOLS).
// Cada prueba comprueba en la cadena la versión del forwarder.
export const NETWORKS = {
    "base-sepolia": {
        chain: baseSepolia,
        forkUrl: "https://sepolia.base.org",
        usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        forwarder: "0x5Fc5423f38032eBc59E10F1bFb92F75DdB9843B8",
        pool: "0x46880b404CD35c165EDdefF7421019F8dD25F4Ad",
        collections: {
            sequentialUsdc: "0xB2aeC85ba3A4ac509879AE4f7d9FFC5E297818D3",
            sequentialNative: "0x2FD835d067Be70A4FE25D2A41E45121eae924989",
            random: "0xFE7f0699e2FCbB82b271598fBB98c6D3a7f83f50", // 81 NFTs, precio alto en testnet
            randomSmall: "0xF8E4d34629c0B3cC156Ca57889C443d5b6A32CE4", // 5 NFTs, muy barata
            specifySoldOut: "0xfFB24E46B7b0273b4e0C3da7dFB2a39a7cD45dd2", // 3/3: no quedan IDs libres
        },
    },
    polygon: {
        chain: polygon,
        forkUrl: "https://polygon-bor-rpc.publicnode.com",
        usdc: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359",
        forwarder: "0xF421Cd361Ac8680e3d1744cB0c62451B99fbD991",
        pool: "0xB6e57ed85c4c9dbfEF2a68711e9d6f36c56e0FcB",
        collections: { sequentialNative: "0x9999a3fB60FE2340f24244676dcA9A48120B9cBC" },
    },
    base: {
        chain: base,
        forkUrl: "https://mainnet.base.org",
        usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        forwarder: "0x65d4D99B7F7655197Bc3569fF772496C0B853F92",
        pool: "0xd0b53D9277642d899DF5C87A3966A349A798F224",
        collections: { sequentialNative: "0x0021128f4e0064a63b8c63e67325303522a79508" },
    },
};
