import { NextRequest, NextResponse } from "next/server";
import { createPublicClient, createWalletClient, formatUnits, Chain, getAddress, isAddress, zeroAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import { registerExactEvmScheme } from "@x402/evm/exact/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { getMintingPageLogoAndName } from "../../../../../lib/supabase";
import { withX402VerifyOnly, VerifyOnlyContext, PaymentAuthorization } from "../../../../../lib/withX402VerifyOnly";
import { createPaywall } from '@x402/paywall';
import { evmPaywall } from '@x402/paywall/evm';
import { readMintContractDataWithMulticall, findUnavailableTokenIds, getUsdcAddress, getWETHUSDCPoolAddress } from "../../../../../lib/mintContractReads";
import { encodeMintCalldata, toCustomFunctionName, withCustomMintFunctions } from "../../../../../lib/forwarderMintCall";
import { MAX_NON_SEQUENTIAL_MINT_AMOUNT, MintRequest, resolveMintRequest } from "../../../../../lib/mintOptions";
// import { facilitator } from "@coinbase/x402";
import { FORWARDER_CONTRACT_ADDRESSES, SUPPORTED_CHAINS, USDC_EIP712, isNativeUsdcChain, isTestnet, nativeUsdcToErc20Amount, usesSelfFacilitator } from "../../../../../lib/networks";
import { getVerifyOnlyFacilitatorClient } from "../../../../../lib/facilitator/verifyOnlyFacilitator";
import {
    getRpcTransport,
    extractOnchainErrorMessage,
    toUserFacingMintError,
    mintErrorResponseInit,
} from "../../../../../lib/rpc";
import { cacheLife } from "next/cache";
import { alertMintFailure } from "../../../../../lib/nativeFundsGuard";
import { countErc721MintsTo } from "../../../../../lib/mintReceipt";

const isDev = process.env.NODE_ENV === "development";
const NFTS2ME_BAZAAR_ICON_URL = "https://app.nfts2me.com/assets/images/logo-text.svg";

function logDev(...args: any[]) {
    if (isDev) {
        console.log(...args);
    }
}

// const EVM_ADDRESS = process.env.EVM_ADDRESS as `0x${string}`;
const PRIVATE_KEY = process.env.PRIVATE_KEY as `0x${string}`;

function getForwarderAddress(chainId: number): `0x${string}` {
    const address = FORWARDER_CONTRACT_ADDRESSES[chainId];
    if (!address) {
        throw new Error(`Forwarder contract address not configured for chainId: ${chainId}`);
    }
    return address;
}

const SLIPPAGE_MULTIPLIER: bigint = 101n;

async function getCachedMintContractData(
    chainId: number,
    contractAddress: `0x${string}`,
    amount: bigint,
) {
    'use cache';
    cacheLife({ revalidate: 60, expire: 120 });

    const chain = SUPPORTED_CHAINS[String(chainId)];
    if (!chain) {
        throw new Error(`Unsupported chainId for cached contract data: ${chainId}`);
    }

    const publicClient = createPublicClient({
        chain,
        transport: getRpcTransport(chainId),
    });

    const contractData = await readMintContractDataWithMulticall(publicClient, chainId, contractAddress, amount);

    return {
        protocolFee: contractData.protocolFee.toString(),
        erc20PaymentAddress: contractData.erc20PaymentAddress,
        mintFee: contractData.mintFee.toString(),
        quoteForOneEth: contractData.quoteForOneEth.toString(),
        mintingType: contractData.mintingType ?? null,
    };
}

const COMMISSION_ENABLED = (() => {
    const raw = process.env.COMMISSION_ENABLED?.trim().toLowerCase();
    if (raw === undefined) return true; // enabled by default
    return raw === "true" || raw === "1" || raw === "yes";
})();
const COMMISSION_AMOUNT = BigInt(process.env.COMMISSION_AMOUNT ?? "10000");
const COMMISSION_DECIMALS = Number(process.env.COMMISSION_DECIMALS ?? "6");

/**
 * Verify-only mint handler response type
 * * Returns the EIP-3009 authorization data for on-chain settlement.
 * The actual minting will be done atomically on-chain using transferWithAuthorization.
 */
type VerifyOnlyResponse = {
    success: boolean;
    message: string;
    authorization?: PaymentAuthorization;
    mintParams: {
        chainId: string;
        contractAddress: string;
        amount: string;
        usdcAddress: string;
        mintFee?: string;
        protocolFee?: string;
        commissionEnabled?: boolean;
        commissionAmount?: string;
        commissionDecimals?: number;
    };
    mintTxHash?: string;
    etherscanTxUrl?: string;
};

/**
 * Handler that receives verified payment authorization but does NOT settle.
 * * This is meant to be used with a smart contract that atomically:
 * 1. Calls USDC.transferWithAuthorization() with the provided authorization
 * 2. Executes the minting operation
 * 3. Reverts everything if either step fails
 */
const handler = async (
    ctx: VerifyOnlyContext,
    chain: Chain,
    contractAddress: string,
    amountStr: string,
    contractData: { protocolFee: bigint; erc20PaymentAddress: `0x${string}`; mintFee: bigint; quoteForOneEth: bigint },
    mintRequest: MintRequest,
): Promise<NextResponse<VerifyOnlyResponse>> => {
    let functionName: string | undefined;
    let args: unknown;
    let forwarderAddress: `0x${string}` | undefined;

    try {
        const amount = BigInt(amountStr || "1");

        const publicClient = createPublicClient({
            chain,
            transport: getRpcTransport(chain.id),
        });

        // Fetch contract data for validation via a single multicall.
        const { protocolFee: protocolFeeForOne, erc20PaymentAddress: contractPaymentAddress, mintFee } = contractData;
        const totalProtocolFee = protocolFeeForOne * amount;

        const USDC_ADDRESS = getUsdcAddress(chain.id);
        if (contractPaymentAddress !== USDC_ADDRESS && contractPaymentAddress !== zeroAddress) {
            throw new Error(unsupportedPaymentTokenMessage(chain.id, contractPaymentAddress));
        }

        // Log the authorization data for debugging
        logDev("VERIFY-ONLY HANDLER: Payment verified!");
        logDev("Authorization:", JSON.stringify(ctx.paymentAuth, null, 2));
        logDev("From:", ctx.paymentAuth.authorization.from);
        logDev("To:", ctx.paymentAuth.authorization.to);
        logDev("Value:", ctx.paymentAuth.authorization.value);

        const account = privateKeyToAccount(PRIVATE_KEY);
        const walletClient = createWalletClient({
            account,
            chain,
            transport: getRpcTransport(chain.id),
        });

        const forwarderAbi = [
            {
                "inputs": [
                    { "internalType": "address", "name": "erc20CollectionPaymentAddress", "type": "address" },
                    { "internalType": "address", "name": "collection", "type": "address" },
                    { "internalType": "uint256", "name": "erc20Amount", "type": "uint256" },
                    { "internalType": "address", "name": "payer", "type": "address" },
                    { "internalType": "uint256", "name": "validAfter", "type": "uint256" },
                    { "internalType": "uint256", "name": "validBefore", "type": "uint256" },
                    { "internalType": "bytes32", "name": "nonce", "type": "bytes32" },
                    { "internalType": "uint8", "name": "v", "type": "uint8" },
                    { "internalType": "bytes32", "name": "r", "type": "bytes32" },
                    { "internalType": "bytes32", "name": "s", "type": "bytes32" },
                    { "internalType": "address", "name": "to", "type": "address" },
                    { "internalType": "uint256", "name": "nftAmount", "type": "uint256" }
                ],
                "name": "mintWithAuthorization",
                "outputs": [],
                "stateMutability": "payable",
                "type": "function"
            },
            {
                "inputs": [
                    { "internalType": "address", "name": "erc20CollectionPaymentAddress", "type": "address" },
                    { "internalType": "address", "name": "collection", "type": "address" },
                    { "internalType": "address", "name": "pool", "type": "address" },
                    { "internalType": "uint256", "name": "erc20Amount", "type": "uint256" },
                    { "internalType": "uint256", "name": "mintingFeeAmount", "type": "uint256" },
                    { "internalType": "address", "name": "payer", "type": "address" },
                    { "internalType": "uint256", "name": "validAfter", "type": "uint256" },
                    { "internalType": "uint256", "name": "validBefore", "type": "uint256" },
                    { "internalType": "bytes32", "name": "nonce", "type": "bytes32" },
                    { "internalType": "uint8", "name": "v", "type": "uint8" },
                    { "internalType": "bytes32", "name": "r", "type": "bytes32" },
                    { "internalType": "bytes32", "name": "s", "type": "bytes32" },
                    { "internalType": "address", "name": "to", "type": "address" },
                    { "internalType": "uint256", "name": "nftAmount", "type": "uint256" }
                ],
                "name": "mintWithAuthorizationNative",
                "outputs": [],
                "stateMutability": "payable",
                "type": "function"
            },
            {
                "inputs": [
                    { "internalType": "address", "name": "erc20CollectionPaymentAddress", "type": "address" },
                    { "internalType": "address", "name": "collection", "type": "address" },
                    { "internalType": "address", "name": "pool", "type": "address" },
                    { "internalType": "uint256", "name": "erc20Amount", "type": "uint256" },
                    { "internalType": "uint256", "name": "protocolFeeAmount", "type": "uint256" },
                    { "internalType": "uint256", "name": "erc20MintingFeeAmount", "type": "uint256" },
                    { "internalType": "address", "name": "payer", "type": "address" },
                    { "internalType": "uint256", "name": "validAfter", "type": "uint256" },
                    { "internalType": "uint256", "name": "validBefore", "type": "uint256" },
                    { "internalType": "bytes32", "name": "nonce", "type": "bytes32" },
                    { "internalType": "uint8", "name": "v", "type": "uint8" },
                    { "internalType": "bytes32", "name": "r", "type": "bytes32" },
                    { "internalType": "bytes32", "name": "s", "type": "bytes32" },
                    { "internalType": "address", "name": "to", "type": "address" },
                    { "internalType": "uint256", "name": "nftAmount", "type": "uint256" }
                ],
                "name": "mintWithAuthorizationUSDCWithNativeProtocolFee",
                "outputs": [],
                "stateMutability": "payable",
                "type": "function"
            },
            {
                "inputs": [
                    { "internalType": "address", "name": "erc20CollectionPaymentAddress", "type": "address" },
                    { "internalType": "address", "name": "collection", "type": "address" },
                    { "internalType": "uint256", "name": "erc20Amount", "type": "uint256" },
                    { "internalType": "uint256", "name": "mintingFeeAmount", "type": "uint256" },
                    { "internalType": "address", "name": "payer", "type": "address" },
                    { "internalType": "uint256", "name": "validAfter", "type": "uint256" },
                    { "internalType": "uint256", "name": "validBefore", "type": "uint256" },
                    { "internalType": "bytes32", "name": "nonce", "type": "bytes32" },
                    { "internalType": "uint8", "name": "v", "type": "uint8" },
                    { "internalType": "bytes32", "name": "r", "type": "bytes32" },
                    { "internalType": "bytes32", "name": "s", "type": "bytes32" },
                    { "internalType": "address", "name": "to", "type": "address" },
                    { "internalType": "uint256", "name": "nftAmount", "type": "uint256" }
                ],
                "name": "mintWithAuthorizationNativeUSDC",
                "outputs": [],
                "stateMutability": "payable",
                "type": "function"
            },
            // Errores del forwarder (IN2MMintmasterX402 / IN2MMintmasterX402Arc), para que la alerta los nombre.
            // UnauthorizedRelayer: quien llama no es relayer (desde 2204/2205).
            // MintNotDelivered: la colección no ha minteado `nftAmount` a `to` (desde 2206/2207); el pago no se consume.
            { "inputs": [], "name": "UnauthorizedRelayer", "type": "error" },
            { "inputs": [], "name": "MintNotDelivered", "type": "error" },
            { "inputs": [], "name": "TransferFailed", "type": "error" },
            { "inputs": [], "name": "SwapFailed", "type": "error" },
            { "inputs": [], "name": "SwapNoOutput", "type": "error" },
            { "inputs": [], "name": "InvalidPool", "type": "error" },
            { "inputs": [], "name": "AddressZero", "type": "error" },
            { "inputs": [], "name": "NotSupportedOnArc", "type": "error" },
            { "inputs": [], "name": "UnsupportedPaymentToken", "type": "error" }
        ] as const;

        const isErc20Usdc = contractPaymentAddress.toLowerCase() === USDC_ADDRESS.toLowerCase();
        const isErc20Native = contractPaymentAddress === zeroAddress;

        let resolvedFunctionName: 'mintWithAuthorization' | 'mintWithAuthorizationNative' | 'mintWithAuthorizationUSDCWithNativeProtocolFee' | 'mintWithAuthorizationNativeUSDC';
        let resolvedArgs: any[];

        // Extract signature components
        const v = parseInt(ctx.paymentAuth.signature.startsWith("0x") ? ctx.paymentAuth.signature.slice(130, 132) : ctx.paymentAuth.signature.slice(128, 130), 16);
        const r = (ctx.paymentAuth.signature.startsWith("0x") ? ctx.paymentAuth.signature.slice(0, 66) : `0x${ctx.paymentAuth.signature.slice(0, 64)}`) as `0x${string}`;
        const s = (ctx.paymentAuth.signature.startsWith("0x") ? `0x${ctx.paymentAuth.signature.slice(66, 130)}` : `0x${ctx.paymentAuth.signature.slice(64, 128)}`) as `0x${string}`;

        const erc20Amount = BigInt(ctx.paymentAuth.authorization.value);
        const payer = ctx.paymentAuth.authorization.from as `0x${string}`;
        const validAfter = BigInt(ctx.paymentAuth.authorization.validAfter);
        const validBefore = BigInt(ctx.paymentAuth.authorization.validBefore);
        const nonce = ctx.paymentAuth.authorization.nonce as `0x${string}`;
        // `to` del forwarder = destinatario del NFT (el pagador).
        // `authorization.to` es el destinatario EIP-3009 del USDC (el forwarder); se valida abajo.
        const to = payer;
        forwarderAddress = getForwarderAddress(chain.id);
        if (getAddress(ctx.paymentAuth.authorization.to) !== getAddress(forwarderAddress)) {
            throw new Error("Payment recipient does not match the forwarder");
        }

        if (isErc20Usdc) {
            if (totalProtocolFee === 0n) {
                logDev("Case 1: USDC, no protocol fee");
                // Case 1: USDC, no protocol fee
                resolvedFunctionName = 'mintWithAuthorization';
                resolvedArgs = [
                    USDC_ADDRESS,
                    contractAddress as `0x${string}`,
                    erc20Amount,
                    payer,
                    validAfter,
                    validBefore,
                    nonce,
                    v,
                    r,
                    s,
                    to,
                    amount
                ];
            } else if (isNativeUsdcChain(chain.id)) {
                throw new Error(
                    "Arc collections priced in ERC-20 USDC with a native protocol fee are not supported. Use a native-priced collection.",
                );
            } else {
                logDev("Case 2: USDC, with protocol fee (native ETH)");
                // Case 2: USDC, with protocol fee (native ETH)
                const poolAddress = getWETHUSDCPoolAddress(chain.id);
                resolvedFunctionName = 'mintWithAuthorizationUSDCWithNativeProtocolFee';
                resolvedArgs = [
                    USDC_ADDRESS,
                    contractAddress as `0x${string}`,
                    poolAddress,
                    erc20Amount,
                    totalProtocolFee,
                    mintFee,
                    payer,
                    validAfter,
                    validBefore,
                    nonce,
                    v,
                    r,
                    s,
                    to,
                    amount
                ];
            }
        } else if (isErc20Native) {
            const mintingFeeAmount = mintFee + totalProtocolFee;
            if (isNativeUsdcChain(chain.id)) {
                logDev("Case Arc: native USDC collection (mint + protocol fee as msg.value, no swap)");
                resolvedFunctionName = 'mintWithAuthorizationNativeUSDC';
                resolvedArgs = [
                    USDC_ADDRESS,
                    contractAddress as `0x${string}`,
                    erc20Amount,
                    mintingFeeAmount,
                    payer,
                    validAfter,
                    validBefore,
                    nonce,
                    v,
                    r,
                    s,
                    to,
                    amount
                ];
            } else {
                if (totalProtocolFee === 0n) {
                    logDev("Case 3: Native ETH, no protocol fee");
                } else {
                    logDev("Case 4: Native ETH, with protocol fee (native ETH)");
                }
                const poolAddress = getWETHUSDCPoolAddress(chain.id);
                resolvedFunctionName = 'mintWithAuthorizationNative';
                resolvedArgs = [
                    USDC_ADDRESS,
                    contractAddress as `0x${string}`,
                    poolAddress,
                    erc20Amount,
                    mintingFeeAmount,
                    payer,
                    validAfter,
                    validBefore,
                    nonce,
                    v,
                    r,
                    s,
                    to,
                    amount
                ];
            }
            logDev("DEBUG: Args: ", resolvedArgs);
        } else {
            throw new Error("Invalid payment configuration");
        }

        // Colecciones no secuenciales (RANDOM, SPECIFY, CUSTOM_URI): no tienen mintTo, así que se usa la
        // gemela `*Custom` de la misma función del forwarder, con los mismos argumentos y, al final, el
        // calldata del mint (mintRandomTo, mintSpecifyTo o mintCustomURITo). El cobro y el precio no cambian;
        // el forwarder comprueba que `to` recibe `amount` NFTs (MintNotDelivered si no).
        let callFunctionName: string = resolvedFunctionName;
        const mintCalldata = encodeMintCalldata(mintRequest, to, amount);
        if (mintCalldata !== null) {
            logDev(`${mintRequest.kind} minting collection: using the Custom forwarder function`);
            callFunctionName = toCustomFunctionName(resolvedFunctionName);
            resolvedArgs = [...resolvedArgs, mintCalldata];
        }

        functionName = callFunctionName;
        args = resolvedArgs;
        logDev("Before sending transaction");
        const hash = await walletClient.writeContract({
            address: forwarderAddress,
            abi: withCustomMintFunctions(forwarderAbi) as any,
            functionName: callFunctionName as any,
            args: resolvedArgs as any,
        });

        logDev("Minting transaction sent. Hash:", hash);

        // Comprobar que ha ido bien
        const txReceipt = await publicClient.waitForTransactionReceipt({ hash });
        if (txReceipt.status !== "success") {
            console.error("Transaction failed:", txReceipt);
            throw new Error(`Minting transaction reverted on-chain (tx: ${hash})`);
        }
        logDev("Minting transaction successful! Hash:", hash);
        const etherscanTxUrl = `${chain.blockExplorers?.default.url}/tx/${hash}`;

        // Red de seguridad: desde 2206/2207 el forwarder ya revierte si `to` no recibe los NFTs
        // (MintNotDelivered), así que esto no debería saltar. Se mantiene por si acaso: si en el recibo no
        // están los Transfer de mint hacia el pagador, se avisa por Telegram para revisarlo a mano.
        // Solo avisa: la TX ya está minada y el cobro hecho, así que la respuesta no cambia. No usa el
        // RPC (los logs vienen en el recibo) y un fallo aquí no puede romper la respuesta.
        try {
            const mintedCount = countErc721MintsTo(txReceipt.logs, contractAddress, to);
            if (BigInt(mintedCount) < amount) {
                await alertMintFailure({
                    chainId: chain.id,
                    context: "x402mint mint not delivered",
                    title: "🚨 Payment charged but mint NOT confirmed",
                    skipDedupe: true,
                    errorMessage:
                        `The forwarder TX succeeded and the payer was charged, but the receipt shows ${mintedCount} of ${amountStr} ` +
                        `ERC-721 mint Transfer events from the collection to the payer. Check the TX and refund the payer by hand ` +
                        `if the NFTs were not delivered. TX: ${etherscanTxUrl}`,
                    url: `/x402mint/${chain.id}/${contractAddress}/${amountStr}`,
                    contractAddress,
                    amount: amountStr,
                    functionName,
                    forwarderAddress,
                    erc20PaymentAddress: contractData.erc20PaymentAddress,
                    args,
                    paymentAuth: ctx.paymentAuth,
                });
            }
        } catch (checkError) {
            console.error("Mint delivery check failed:", checkError);
        }

        const mintParams = {
            chainId: String(chain.id),
            contractAddress,
            amount: amountStr,
            usdcAddress: USDC_ADDRESS,
            ...(isDev && {
                mintFee: mintFee.toString(),
                protocolFee: totalProtocolFee.toString(),
                commissionEnabled: COMMISSION_ENABLED,
                commissionAmount: COMMISSION_ENABLED ? COMMISSION_AMOUNT.toString() : "0",
                commissionDecimals: COMMISSION_DECIMALS,
            }),
        };

        // Return the authorization data for on-chain execution
        // The client/contract can use this to call transferWithAuthorization atomically
        return NextResponse.json({
            success: true,
            message: "Payment verified and minted on-chain!",
            ...(isDev && { authorization: ctx.paymentAuth }),
            mintParams,
            mintTxHash: hash,
            etherscanTxUrl,
        });

    } catch (error) {
        console.error("Verification handler failed:", error);
        const rawMessage = extractOnchainErrorMessage(error);
        const details = toUserFacingMintError(rawMessage);

        try {
            await alertMintFailure({
                chainId: chain.id,
                context: "x402mint settlement",
                errorMessage: rawMessage,
                userFacingMessage: details,
                httpStatus: 500,
                url: `/x402mint/${chain.id}/${contractAddress}/${amountStr}`,
                contractAddress,
                amount: amountStr,
                functionName,
                forwarderAddress,
                erc20PaymentAddress: contractData.erc20PaymentAddress,
                args,
                paymentAuth: ctx.paymentAuth,
            });
        } catch {
            // No dejamos que alertas por Telegram rompan la respuesta del endpoint.
        }
        // HTTP/2 ignora statusText; el paywall lo recupera de x-x402-error / JSON vía el parche del HTML 402.
        return NextResponse.json(
            {
                error: details,
                details,
            } as unknown as VerifyOnlyResponse,
            mintErrorResponseInit(details),
        );
    }
};

/**
 * x402 route configuration
 * Fetches the mint fee dynamically from the contract
 */
function getMintNftX402Config(
    collectionName: string,
    collectionLogo: string | undefined,
    chain: Chain,
    network: `${string}:${string}`,
    contractAddress: string,
    amount: string,
    contractData: { protocolFee: bigint; erc20PaymentAddress: `0x${string}`; mintFee: bigint; quoteForOneEth: bigint },
    mintRequest: MintRequest,
) {
    const forwarderAddress = getForwarderAddress(chain.id);
    const canonicalContractAddress = contractAddress.toLowerCase();
    const blockExplorerUrl = chain.blockExplorers?.default.url || "https://app.nfts2me.com";
    const chainTag = chain.id === 8453 ? "base" : chain.id === 84532 ? "base-sepolia" : chain.id === 5042 ? "arc" : "evm";
    const description =
        `Mint NFTs from the "${collectionName}" collection on ${chain.name} through NFTs2Me using x402. ` +
        `${mintInstructions(mintRequest)} Collection contract: ${canonicalContractAddress}`;
    const queryDiscovery = mintQueryDiscovery(mintRequest);

    return {
        accepts: [
            {
                scheme: "exact",
                price: async () => {
                    const { protocolFee: protocolFeeForOne, erc20PaymentAddress, mintFee, quoteForOneEth } = contractData;

                    const totalProtocolFee = protocolFeeForOne * BigInt(amount);

                    const USDC_ADDRESS = getUsdcAddress(chain.id);
                    if (erc20PaymentAddress !== USDC_ADDRESS && erc20PaymentAddress !== zeroAddress) {
                        throw new Error(unsupportedPaymentTokenMessage(chain.id, erc20PaymentAddress));
                    }

                    const isErc20Usdc = erc20PaymentAddress.toLowerCase() === USDC_ADDRESS.toLowerCase();
                    const isErc20Native = erc20PaymentAddress === zeroAddress;

                    let finalPrice: bigint;

                    if (isErc20Usdc) {
                        if (totalProtocolFee === 0n) {
                            finalPrice = mintFee;
                        } else {
                            const usdcProtocolFee = (totalProtocolFee * quoteForOneEth) / 10n ** 18n;
                            const usdcProtocolFeeWithSlippage = (usdcProtocolFee * SLIPPAGE_MULTIPLIER + 99n) / 100n;
                            finalPrice = mintFee + usdcProtocolFeeWithSlippage;
                        }
                    } else if (isErc20Native) {
                        const totalNativeFee = mintFee + totalProtocolFee;
                        if (isNativeUsdcChain(chain.id)) {
                            // 1:1 native USDC ↔ ERC-20 USDC. No DEX slippage. Ceiling keeps 18→6 conversion safe.
                            finalPrice = nativeUsdcToErc20Amount(totalNativeFee);
                        } else if (totalProtocolFee === 0n) {
                            const usdcMintFee = (mintFee * quoteForOneEth) / 10n ** 18n;
                            const usdcMintFeeWithSlippage = (usdcMintFee * SLIPPAGE_MULTIPLIER + 99n) / 100n;
                            finalPrice = usdcMintFeeWithSlippage;
                        } else {
                            const usdcTotalFee = (totalNativeFee * quoteForOneEth) / 10n ** 18n;
                            const usdcTotalFeeWithSlippage = (usdcTotalFee * SLIPPAGE_MULTIPLIER + 99n) / 100n;
                            finalPrice = usdcTotalFeeWithSlippage;
                        }
                    } else {
                        throw new Error("Invalid payment configuration");
                    }

                    const commission = COMMISSION_ENABLED ? COMMISSION_AMOUNT : 0n;
                    const price = finalPrice + commission;
                    logDev("DEBUG: Contract data fetched:", { totalProtocolFee, erc20PaymentAddress, mintFee, commission, commissionEnabled: COMMISSION_ENABLED, finalPrice: finalPrice.toString(), price: price.toString() });

                    const eip712 = USDC_EIP712[chain.id];
                    if (eip712) {
                        return {
                            amount: price.toString(),
                            asset: USDC_ADDRESS,
                            extra: { name: eip712.name, version: eip712.version },
                        };
                    }
                    return formatUnits(price, COMMISSION_DECIMALS);
                },
                network,
                payTo: forwarderAddress,
            },
        ],
        description,
        mimeType: "application/json",
        serviceName: toBazaarServiceName(collectionName),
        tags: ["nft", "mint", "erc721", "nfts2me", chainTag],
        iconUrl: getBazaarIconUrl(collectionLogo),
        extensions: {
            ...declareDiscoveryExtension({
                pathParams: {
                    amount,
                },
                pathParamsSchema: {
                    properties: {
                        amount: {
                            type: "string",
                            pattern: "^[1-9][0-9]{0,5}$",
                            description: "Positive integer number of NFTs to mint from this collection (1–999999)",
                        },
                    },
                    required: ["amount"],
                    additionalProperties: false,
                },
                // Parámetros de la query que exige el tipo de mint de la colección (tokenIds, cid).
                ...(queryDiscovery ?? {}),
                output: {
                    example: {
                        success: true,
                        message: "Payment verified and minted on-chain!",
                        mintParams: {
                            chainId: chain.id.toString(),
                            contractAddress: canonicalContractAddress,
                            amount,
                            usdcAddress: getUsdcAddress(chain.id),
                        },
                        mintTxHash: `0x${"0".repeat(64)}`,
                        etherscanTxUrl: `${blockExplorerUrl}/tx/0x${"0".repeat(64)}`,
                    },
                    schema: {
                        type: "object",
                        properties: {
                            success: { type: "boolean" },
                            message: { type: "string" },
                            mintParams: {
                                type: "object",
                                properties: {
                                    chainId: { type: "string" },
                                    contractAddress: { type: "string" },
                                    amount: { type: "string" },
                                    usdcAddress: { type: "string" },
                                },
                                required: ["chainId", "contractAddress", "amount", "usdcAddress"],
                            },
                            mintTxHash: {
                                type: "string",
                                pattern: "^0x[a-fA-F0-9]{64}$",
                            },
                            etherscanTxUrl: {
                                type: "string",
                                format: "uri",
                            },
                        },
                        required: ["success", "message", "mintParams", "mintTxHash", "etherscanTxUrl"],
                    },
                },
            }),
        },
    };
}




function validateChainConfig(chainId: number) {
    const chain = SUPPORTED_CHAINS[String(chainId)];
    if (!chain) {
        throw new Error(`Chain ${chainId} is not supported. Supported chainIds: ${Object.keys(SUPPORTED_CHAINS).join(", ")}`);
    }

    const forwarder = FORWARDER_CONTRACT_ADDRESSES[chainId];
    if (!forwarder) {
        throw new Error(`Forwarder contract address not configured for chainId: ${chainId}`);
    }

    // Validate USDC Address
    getUsdcAddress(chainId);

    // Pool Uniswap solo en cadenas donde el nativo no es USDC (quote nativo↔USDC).
    if (!isNativeUsdcChain(chainId)) {
        getWETHUSDCPoolAddress(chainId);
    }
}

function formatLogoUrl(ipfsUrl?: string | null): string | undefined {
    if (!ipfsUrl) return undefined;
    if (ipfsUrl.startsWith("ipfs://")) {
        return ipfsUrl.replace("ipfs://", "https://ipfs.io/ipfs/");
    }
    return ipfsUrl;
}

function getBazaarIconUrl(collectionLogo?: string): string {
    const logoUrl = formatLogoUrl(collectionLogo);
    if (!logoUrl) return NFTS2ME_BAZAAR_ICON_URL;

    try {
        const parsedUrl = new URL(logoUrl);
        return parsedUrl.protocol === "https:" || parsedUrl.protocol === "http:"
            ? logoUrl
            : NFTS2ME_BAZAAR_ICON_URL;
    } catch {
        return NFTS2ME_BAZAAR_ICON_URL;
    }
}

function parseMintAmountParam(raw: string): { ok: true; amount: string } | { ok: false; error: string } {
    let decoded = raw;
    try {
        decoded = decodeURIComponent(raw);
    } catch {
        decoded = raw;
    }
    decoded = decoded.trim();
    if (!/^[1-9][0-9]{0,5}$/.test(decoded)) {
        return {
            ok: false,
            error: `Invalid mint amount "${decoded}". Must be a positive integer with no extra characters (1–999999).`,
        };
    }
    return { ok: true, amount: decoded };
}

/** Mensaje del 409 de SPECIFY, o undefined si todos los IDs se pueden mintear. */
function unavailableTokenIdsMessage(unavailable: { minted: bigint[]; outOfRange: bigint[] }): string | undefined {
    const list = (ids: bigint[]) => ids.slice(0, 20).join(", ") + (ids.length > 20 ? ", ..." : "");
    const parts: string[] = [];
    if (unavailable.outOfRange.length > 0) {
        parts.push(`not part of this collection: ${list(unavailable.outOfRange)}`);
    }
    if (unavailable.minted.length > 0) {
        parts.push(`already minted: ${list(unavailable.minted)}`);
    }
    if (parts.length === 0) return undefined;
    return `Some token IDs cannot be minted (${parts.join("; ")}). Choose other token IDs.`;
}

/** Frase de la descripción de Bazaar que explica cómo pedir el mint en esta colección. */
function mintInstructions(mintRequest: MintRequest): string {
    switch (mintRequest.kind) {
        case "random":
            return `Set the amount in the URL to the number of NFTs to mint (up to ${MAX_NON_SEQUENTIAL_MINT_AMOUNT}); the token IDs are assigned at random.`;
        case "specify":
            return `Choose the token IDs with the "tokenIds" query parameter (comma-separated) and set the amount in the URL to how many you chose (up to ${MAX_NON_SEQUENTIAL_MINT_AMOUNT}).`;
        case "customUri":
            return `Mints 1 NFT with your own metadata: set the amount in the URL to 1 and pass the IPFS CID of the metadata in the "cid" query parameter (optionally "soulbound=true").`;
        default:
            return "Set the amount in the URL to the number of NFTs to mint.";
    }
}

/** Parámetros de query que se declaran en Bazaar para los tipos de mint que los necesitan. */
function mintQueryDiscovery(mintRequest: MintRequest): { input: Record<string, unknown>; inputSchema: Record<string, unknown> } | undefined {
    if (mintRequest.kind === "specify") {
        return {
            input: { tokenIds: mintRequest.tokenIds.join(",") },
            inputSchema: {
                properties: {
                    tokenIds: {
                        type: "string",
                        pattern: "^[1-9][0-9]*(,[1-9][0-9]*)*$",
                        description: "Comma-separated token IDs to mint. Their count must equal the amount in the URL. Already minted IDs are rejected.",
                    },
                },
                required: ["tokenIds"],
            },
        };
    }
    if (mintRequest.kind === "customUri") {
        return {
            input: { cid: mintRequest.cidHash, soulbound: String(mintRequest.soulbound) },
            inputSchema: {
                properties: {
                    cid: {
                        type: "string",
                        description: 'IPFS CID of the token metadata: CIDv0 ("Qm..."), CIDv1 dag-pb sha2-256 ("bafybei...") or its 32-byte sha2-256 digest ("0x...").',
                    },
                    soulbound: {
                        type: "string",
                        enum: ["true", "false"],
                        description: "If true, the NFT is minted as a non-transferable soulbound token. Defaults to false.",
                    },
                },
                required: ["cid"],
            },
        };
    }
    return undefined;
}

function unsupportedPaymentTokenMessage(chainId: number, paymentAddress: string): string {
    const usdc = getUsdcAddress(chainId);
    return `Unsupported payment token ${paymentAddress}. Only USDC (${usdc}) and Native (${zeroAddress}) are supported.`;
}

function toBazaarServiceName(collectionName: string): string {
    const printableAsciiName = collectionName
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^\x20-\x7E]/g, "")
        .trim();
    return (printableAsciiName || "NFTs2Me").slice(0, 32);
}

export async function GET(req: NextRequest, props: { params: Promise<{ chainId: string, contractAddress: string, amount: string }> }) {
    logDev("GET /x402mint request received");
    const params = await props.params;
    const { chainId, contractAddress, amount } = params;

    // 1. Sanitize and validate chainId
    const chain = SUPPORTED_CHAINS[chainId];
    if (!chain) {
        return NextResponse.json(
            {
                error: `Unsupported chainId: ${chainId}`,
                supportedChainIds: Object.keys(SUPPORTED_CHAINS),
            },
            { status: 400 }
        );
    }

    // Validate that all chain-dependent configurations are present
    try {
        validateChainConfig(chain.id);
    } catch (err: any) {
        return NextResponse.json(
            {
                error: `Invalid chain configuration: ${err.message}`,
            },
            { status: 400 }
        );
    }

    // 2. Sanitize and validate contractAddress using Viem's isAddress
    if (!isAddress(contractAddress)) {
        return NextResponse.json(
            { error: `Invalid contract address format: ${contractAddress}` },
            { status: 400 }
        );
    }

    // 3. Sanitize and validate amount (digits only; reject junk like "1\\")
    const parsedAmountParam = parseMintAmountParam(amount);
    if (!parsedAmountParam.ok) {
        return NextResponse.json(
            { error: parsedAmountParam.error },
            mintErrorResponseInit(parsedAmountParam.error, 400),
        );
    }
    const parsedAmount = parsedAmountParam.amount;

    let erc20PaymentAddress: `0x${string}` | undefined;
    try {
        // Precarga de datos del contrato para evitar llamadas duplicadas al RPC
    const cachedContractData = await getCachedMintContractData(
        chain.id,
        contractAddress as `0x${string}`,
        BigInt(parsedAmount),
    );

    const contractData = {
        protocolFee: BigInt(cachedContractData.protocolFee),
        erc20PaymentAddress: cachedContractData.erc20PaymentAddress as `0x${string}`,
        mintFee: BigInt(cachedContractData.mintFee),
        quoteForOneEth: BigInt(cachedContractData.quoteForOneEth),
    } as const;
    erc20PaymentAddress = contractData.erc20PaymentAddress;

    // Qué se mintea según el tipo de la colección y la query (lib/mintOptions.ts):
    //   SEQUENTIAL  mintTo, sin parámetros          RANDOM      mintRandomTo, hasta 100 NFTs
    //   SPECIFY     ?tokenIds=12,45 (mintSpecifyTo) CUSTOM_URI  ?cid=…&soulbound=… (mintCustomURITo), 1 NFT
    // Lo que no encaja se rechaza aquí, antes de pedir el pago: con el forwarder 2206/2207 la TX revertiría
    // sin cobrar, pero después de que el cliente haya firmado.
    // Si mintingType() no se puede leer (contratos v1 o ajenos) se trata como secuencial.
    const searchParams = req.nextUrl.searchParams;
    const resolvedMintRequest = resolveMintRequest(cachedContractData.mintingType, BigInt(parsedAmount), {
        tokenIds: searchParams.get("tokenIds"),
        cid: searchParams.get("cid"),
        soulbound: searchParams.get("soulbound"),
    });
    if (!resolvedMintRequest.ok) {
        return NextResponse.json(
            { error: resolvedMintRequest.error },
            mintErrorResponseInit(resolvedMintRequest.error, 400),
        );
    }
    const mintRequest = resolvedMintRequest.value;

    // SPECIFY: los IDs tienen que estar libres. Se comprueba en cada petición (sin caché) para no pedir
    // una firma por un ID que ya tiene dueño. Si otro lo mintea entre el 402 y el pago, la TX revierte.
    if (mintRequest.kind === "specify") {
        const unavailable = await findUnavailableTokenIds(
            createPublicClient({ chain, transport: getRpcTransport(chain.id) }),
            chain.id,
            contractAddress as `0x${string}`,
            mintRequest.tokenIds,
        );
        const message = unavailableTokenIdsMessage(unavailable);
        if (message) {
            return NextResponse.json(
                { error: message },
                mintErrorResponseInit(message, 409),
            );
        }
    }

    if (isNativeUsdcChain(chain.id)) {
        const usdc = getUsdcAddress(chain.id);
        const isUsdc = contractData.erc20PaymentAddress.toLowerCase() === usdc.toLowerCase();
        const isNative = contractData.erc20PaymentAddress === zeroAddress;
        if (!isUsdc && !isNative) {
            return NextResponse.json(
                { error: unsupportedPaymentTokenMessage(chain.id, contractData.erc20PaymentAddress) },
                { status: 400 },
            );
        }
        if (isUsdc && contractData.protocolFee !== 0n) {
            return NextResponse.json(
                {
                    error: "Arc collections priced in ERC-20 USDC with a native protocol fee are not supported. Use a native-priced collection.",
                },
                { status: 400 },
            );
        }
    }

    // Fetch minting page info from Supabase
    const mintingPageInfo = await getMintingPageLogoAndName(chainId, contractAddress);

    const testnet = isTestnet(chain.id);

    // PayAI (u otro hosted) en las redes que cubre; Arc y futuras van a nuestro facilitador verify-only.
    const facilitatorClient = usesSelfFacilitator(chain.id)
        ? getVerifyOnlyFacilitatorClient()
        : new HTTPFacilitatorClient({
            url: testnet
                ? (process.env.TESTNET_FACILITATOR_URL || "https://x402.org/facilitator")
                : (process.env.FACILITATOR_URL || "https://facilitator.payai.network"),
        });

    // Si quiero usar el de Coinbase.
    // Para eso tengo que hacer lo siguiente
    // - Añadir el facilitator de coinbase (https://docs.cdp.coinbase.com/x402/quickstart-for-sellers#running-on-mainnet)
    // - Darnos de alta en cdp.coinbase.com 
    // - Añadir estas dos variables:
    //   CDP_API_KEY_ID=your-api-key-id
    //   CDP_API_KEY_SECRET=your-api-key-secret
    // const facilitatorClient = testnet
    //     ? new HTTPFacilitatorClient({ url: facilitatorUrl })
    //     : new HTTPFacilitatorClient(facilitator);

    const dynamicServer = new x402ResourceServer(facilitatorClient);
    registerExactEvmScheme(dynamicServer);
    dynamicServer.registerExtension(bazaarResourceServerExtension);

    const appName = mintingPageInfo?.name || process.env.APP_NAME || "NFTs2Me x402 Service";
    const appLogo = formatLogoUrl(mintingPageInfo?.ipfs_logo) || process.env.APP_LOGO || "/x402-icon-blue.png";
    const collectionName =
        mintingPageInfo?.name ||
        `NFT ${contractAddress.slice(0, 10)}...${contractAddress.slice(-4)}`;
    const collectionLogo = formatLogoUrl(mintingPageInfo?.ipfs_logo);

    logDev("Creating paywall");
    const dynamicPaywall = createPaywall()
        .withNetwork(evmPaywall)
        .withConfig({
            appName,
            appLogo,
            testnet,
        })
        .build();

    // Use withX402VerifyOnly instead of withX402
    // This verifies payment but does NOT settle - we handle settlement on-chain
    logDev("Creating protectedHandler via withX402VerifyOnly");
    // Keep the collection identity concrete and only the amount dynamic so Bazaar
    // creates one catalog entry per collection instead of one global gateway entry.
    const bazaarRoutePattern = `GET /x402mint/${chain.id}/${contractAddress.toLowerCase()}/:amount`;
    const protectedHandler = withX402VerifyOnly(
        (_request: NextRequest, context: VerifyOnlyContext) => handler(context, chain, contractAddress, parsedAmount, contractData, mintRequest),
        getMintNftX402Config(
            collectionName,
            collectionLogo,
            chain,
            `eip155:${chain.id}`,
            contractAddress,
            parsedAmount,
            contractData,
            mintRequest,
        ),
        dynamicServer,
        bazaarRoutePattern,
        undefined,
        dynamicPaywall,
        true,
        {
            contractAddress,
            amount: parsedAmount,
            erc20PaymentAddress: contractData.erc20PaymentAddress,
        },
    );

    return protectedHandler(req);
    } catch (error) {
        console.error("GET /x402mint failed:", error);
        const rawMessage = extractOnchainErrorMessage(error);
        const details = toUserFacingMintError(rawMessage);
        try {
            if (req.method !== "HEAD") {
                await alertMintFailure({
                    chainId: chain.id,
                    context: "x402mint GET",
                    errorMessage: rawMessage,
                    userFacingMessage: details,
                    httpStatus: 500,
                    url: `/x402mint/${chainId}/${contractAddress}/${parsedAmount}`,
                    contractAddress,
                    amount: parsedAmount,
                    erc20PaymentAddress,
                });
            }
        } catch {
            // No dejamos que Telegram rompa la respuesta.
        }
        return NextResponse.json(
            { error: details, details },
            mintErrorResponseInit(details),
        );
    }
}
