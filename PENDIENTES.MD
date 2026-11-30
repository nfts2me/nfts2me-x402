# Pendientes

Estado a 2026-11-30. La ruta de producción es `GET /x402mint/...`, con verify-only y mint atómico en el forwarder.

## Hecho

- **Forwarders 2206/2207 en producción** (2026-11-30). Sustituyen a 2204/2205 en las cuatro redes. Comprueban con `balanceOf` que el NFT llega al pagador (`MintNotDelivered`; si no, la TX revierte y el pago no se consume). Se comprobó en cadena la versión, el owner, `isRelayer` y que el bytecode es el del repo de contratos. Direcciones anteriores en `lib/networks.ts` (comentadas) y en `nfts2me-contracts/docs/contratos.md`. El ABI del forwarder del handler incluye ya todos sus errores, así que llegan a la alerta con nombre.
- **Colecciones RANDOM soportadas** (2026-11-30). El handler usa las funciones `*Custom` del forwarder con `mintRandomTo(to, n)`, hasta 100 NFTs por pago. Probado en un fork de Base Sepolia con los forwarders desplegados; falta un mint real con pago (ver «Errores y fragilidad»). Ver [docs/flujo-de-pago.md](docs/flujo-de-pago.md#tipo-de-mint).
- **Colecciones no secuenciales rechazadas** (2026-11-22; desde el 2026-11-30 solo SPECIFY y CUSTOM_URI). El gateway responde 400 si `mintingType() ≠ 0`, porque el forwarder cobraba sin mintear. Además, el handler comprueba en el recibo que se han minteado los NFTs y avisa por Telegram si faltan. Ver [docs/flujo-de-pago.md](docs/flujo-de-pago.md#tipo-de-mint).
- **Forwarders 2204/2205** (2026-11-04, retirados el 2026-11-30). Se probó el 402 en las cuatro redes y un mint real con pago con las colecciones de prueba de [docs/operacion.md](docs/operacion.md#colecciones-de-prueba). Los antiguos, que son vulnerables, no se deben volver a usar.

## Por decidir

- **Mints con precio 0.** La comisión está desactivada en producción, así que las colecciones gratuitas salen a 0 USDC y el gas lo paga nuestra wallet sin límite. Hay tres opciones: activar la comisión, poner un precio mínimo que cubra el gas o rechazar las colecciones gratuitas. Ver [docs/seguridad.md](docs/seguridad.md).

## Errores y fragilidad

- La app (`monorepo-n2m`, `X402MintShowcase.tsx` y el `<link rel="payments">` de la página de mint) ofrece x402 en cualquier colección, también en las SPECIFY y CUSTOM_URI, que el gateway rechaza con 400. Se decidió soportar los tipos en lugar de ocultar el botón: queda SPECIFY (ver «Funcionalidad»). Mientras tanto, en esas colecciones el botón lleva a un error.
- **Probar 2206/2207 con mint real** en las colecciones de prueba de [docs/operacion.md](docs/operacion.md#colecciones-de-prueba) tras desplegar el gateway con las direcciones nuevas, incluida una RANDOM. Hasta ahora se ha probado en forks de Base Sepolia, Polygon y Base con los forwarders desplegados, y en Arc con una simulación (`eth_call` con saldo simulado) contra la red real: ningún mint real con pago.
- `pnpm lint` falla: `eslint-plugin-react` 7.37.5 no funciona con ESLint 10.
- El logo por defecto `/x402-icon-blue.png` no existe en `public/`.
- `COMMISSION_DECIMALS` da formato a todo el precio. Si deja de valer 6, el cobro sale mal. Habría que usar 6 (decimales de USDC) para el precio y dejar la variable solo para la comisión, o quitarla.
- Los parches del paywall dependen del texto minificado de `@x402/paywall` 2.26.0, pero `package.json` admite `^2.26.0`. Conviene fijar la versión exacta o comprobar al arrancar que los parches se aplican.
- El cron queda abierto si no hay `CRON_SECRET` (en producción sí está definido).
- Los deploys de Preview no tienen variables de entorno y `/x402mint` falla en ellos.
- `matic-network` en CoinGecko: comprobar que sigue dando precio para POL (si no, el cron avisa con «could not fetch USD price»).

## Mejoras

- No crear servidor x402, paywall y `initialize()` (`GET /supported` al facilitador) en cada petición. Por ejemplo, cachear el `x402ResourceServer` por facilitador.
- Deduplicar las alertas de Telegram entre instancias (hoy la memoria es por instancia).
- Firmas de smart wallets (EIP-1271/6492): el forwarder solo acepta `v,r,s`.
- Comprobar si PayAI cataloga en Bazaar recursos que solo pasan por `/verify`.
- Tests de integración de `/x402mint` (402, pago válido, errores) en Base Sepolia.

## Funcionalidad

- **Colecciones SPECIFY.** Los forwarders 2206/2207 ya lo permiten con las funciones `*Custom` y `mintSpecifyTo(to, ids)` (probado en un fork). Falta en el gateway: llevar los IDs en la URL, comprobar que están libres antes de pedir el pago, cambiar el esquema de Bazaar y que la app envíe los IDs elegidos. Hoy responden 400.
- **Colecciones CUSTOM_URI.** Necesitan el CID del metadata: fuera de alcance. Hoy responden 400.
- **Arc:** colecciones en ERC-20 USDC con protocol fee nativo (hoy devuelven 400; casi todas las de Arc son nativas).
- **Permit2** para tokens sin EIP-3009. Es lo que bloquea Robinhood (`4663`, USDG), que además necesita forwarder y facilitador.

## Limpieza

- Código muerto: `app/api/mint/…` y `app/mint/page.tsx` (comentados), `readMintContractDataWithOptimisticAllowance`, `validateMintPaymentConfiguration`, `ERC20_ALLOWANCE_ABI`, el `server` exportado por `proxy.ts`, el paquete `@coinbase/x402` y los imports sin usar de `app/page.tsx`.
- `package.json` se llama `"example"`.
- Variable `NEXT_PUBLIC_SUPABASE_ANON_KEY` sin usar en `.env.local`.
- `maybeSendDailyNativeBalanceAlert` no envía nada; solo clasifica. El nombre confunde.
- El `console.log` de `readMintContractDataWithMulticall` sale también en producción.
- Demo `/premium` (`proxy.ts`): decidir si se mantiene.

## Fuera de alcance

- Reembolsos si se cobra y el mint revierte: en el flujo atómico van en la misma TX. El único caso es que se ejecute la autorización fuera del gateway, y se resuelve a mano (ver [docs/seguridad.md](docs/seguridad.md)).
- No reactivar `/api/mint` (settle después del mint, no atómico).
