# Pendientes

Estado a 2026-11-30. La ruta de producción es `GET /x402mint/...`, con verify-only y mint atómico en el forwarder.

## Hecho

- **Forwarders 2206/2207 en producción** (2026-11-30). Sustituyen a 2204/2205 en las cuatro redes. Comprueban con `balanceOf` que el NFT llega al pagador (`MintNotDelivered`; si no, la TX revierte y el pago no se consume). Se comprobó en cadena la versión, el owner, `isRelayer` y que el bytecode es el del repo de contratos. Direcciones anteriores en `lib/networks.ts` (comentadas) y en `nfts2me-contracts/docs/contratos.md`. El ABI del forwarder del handler incluye ya todos sus errores, así que llegan a la alerta con nombre.
- **Todos los tipos de mint soportados** (2026-11-30). RANDOM (`mintRandomTo`, hasta 100), SPECIFY (`?tokenIds=…`, `mintSpecifyTo`, hasta 100) y CUSTOM_URI (`?cid=…&soulbound=…`, `mintCustomURITo`, 1 NFT), con las funciones `*Custom` del forwarder. Probado en un fork de Base Sepolia con los forwarders desplegados; SPECIFY y CUSTOM_URI, cambiando el tipo de una colección RANDOM en el fork, porque no hay ninguna con mint abierto en la testnet. Falta un mint real con pago (ver «Errores y fragilidad»). Ver [docs/flujo-de-pago.md](docs/flujo-de-pago.md#tipo-de-mint).
- **Pruebas en el repo** (2026-11-30): `pnpm test:unit`, `test:fork`, `test:replay` y `test:arc` ([scripts/fork-tests/README.md](scripts/fork-tests/README.md)).
- **Cobro sin mint en colecciones no secuenciales** (detectado el 2026-11-22). Primero se rechazaron con 400 y se añadió el aviso de Telegram si el recibo no trae los mints; desde el 2026-11-30 el forwarder revierte (`MintNotDelivered`) y los tres tipos están soportados.
- **Forwarders 2204/2205** (2026-11-04, retirados el 2026-11-30). Se probó el 402 en las cuatro redes y un mint real con pago con las colecciones de prueba de [docs/operacion.md](docs/operacion.md#colecciones-de-prueba). Los antiguos, que son vulnerables, no se deben volver a usar.

## Por decidir

- **Mints con precio 0.** La comisión está desactivada en producción, así que las colecciones gratuitas salen a 0 USDC y el gas lo paga nuestra wallet sin límite. Hay tres opciones: activar la comisión, poner un precio mínimo que cubra el gas o rechazar las colecciones gratuitas. Ver [docs/seguridad.md](docs/seguridad.md).

## Errores y fragilidad

- **La app no envía los parámetros de SPECIFY ni de CUSTOM_URI** (`monorepo-n2m`, `X402MintShowcase.tsx` y el `<link rel="payments">` de la página de mint). Abre siempre `…/{cantidad}`: en SPECIFY tiene que añadir `?tokenIds=` con los IDs elegidos (hoy da 400) y en RANDOM limitar la cantidad a 100. En CUSTOM_URI la página no tiene flujo de mint propio, así que el botón da 400: habría que ocultarlo o montar la subida del metadata.
- **Falta un mint real con pago** tras el despliegue del 2026-11-30, en las colecciones de prueba de [docs/operacion.md](docs/operacion.md#colecciones-de-prueba): secuencial, RANDOM y Arc. De SPECIFY con IDs libres y de CUSTOM_URI no hay colección de prueba: hay que crear una. Hasta ahora todo se ha probado en forks y, en Arc, con una simulación contra la red real.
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
- Tests de integración de `/x402mint` (el handler de Next con un pago válido). Las pruebas de `scripts/fork-tests/` construyen la llamada al forwarder con los mismos helpers, pero no ejecutan `route.ts` ni el verify del facilitador. Haría falta poder apuntar el RPC del gateway a un fork.

## Funcionalidad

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
