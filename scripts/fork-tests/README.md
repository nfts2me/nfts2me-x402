# Pruebas del gateway x402

Scripts para comprobar el gateway sin gastar dinero ni tocar la red real. No son un framework de tests: cada script imprime `OK` / `FALLO` por comprobación y sale con código 1 si algo falla.

Importan los helpers reales del gateway (`lib/mintOptions.ts`, `lib/forwarderMintCall.ts`, `lib/mintReceipt.ts`), así que prueban el mismo código que usa el handler. No usan ninguna clave: en los forks, la wallet del gateway se suplanta con anvil.

## Requisitos

- Node ≥ 22.18 (importa los `.ts` de `lib/` directamente).
- `anvil` de [Foundry](https://book.getfoundry.sh/) en el `PATH`, para las pruebas en fork.

## Qué hay

| Comando | Script | Qué comprueba |
| --- | --- | --- |
| `pnpm test:unit` | `unit.test.mjs` | Sin fork. Validación de la petición por tipo de mint (`tokenIds`, `cid`, `soulbound`, límites), conversión CID ↔ `bytes32`, calldata de las funciones `*Custom` y recuento de mints del recibo. Una comprobación opcional usa la red (la factory de Base Sepolia). |
| `pnpm test:fork [red\|all]` | `forwarders.fork.mjs` | Fork de `base-sepolia` (por defecto), `polygon` o `base`. Llama a los forwarders **desplegados** como lo hace el handler: misma función, mismo precio. Mintea en colecciones reales secuenciales y, en Base Sepolia, también RANDOM, SPECIFY y CUSTOM_URI. |
| `pnpm test:replay` | `replay.fork.mjs` | Fork de Base Sepolia. Una misma autorización enviada dos veces en el mismo bloque da un solo mint y un solo cobro; pagar 1 NFT y pedir 2 revierte. |
| `pnpm test:arc` | `arc-sim.mjs` | Arc no se puede emular en un fork. Simula el mint contra la red real con `eth_call` y un saldo simulado. No envía nada. |
| `node scripts/fork-tests/find-collections.mjs [todas]` | `find-collections.mjs` | Lista las colecciones NFTs2Me de Base Sepolia por tipo de mint, para elegir colecciones de prueba. |

`run.mjs` arranca anvil, ejecuta el script y lo para. Variables: `ANVIL_PORT` (por defecto 8546) y `FORK_URL` (otro RPC para el fork).

## Límites

- **No prueban el handler de Next** (`route.ts`) ni el verify del facilitador: construyen la llamada al forwarder con los mismos helpers y la misma fórmula de precio (`buildForwarderCall` en `shared.mjs`). Si cambia la elección de función o el precio en `route.ts`, hay que cambiarlo también ahí.
- **SPECIFY y CUSTOM_URI se prueban cambiando el tipo de una colección RANDOM en el fork** (`setMintingTypeOnFork`), porque en Base Sepolia no hay ninguna con mint abierto. Las tres comparten implementación (`N2MERC721NS`), así que el código que se ejecuta es el desplegado, pero no es una colección creada con ese tipo.
- **Las direcciones están copiadas** de `lib/networks.ts` en `config.mjs` y `arc-sim.mjs`. Si cambia un forwarder, cámbialo en los dos sitios. Cada prueba comprueba en la cadena la versión del forwarder y que el relayer está autorizado.
- Las colecciones de prueba pueden agotarse o cerrar el mint. `find-collections.mjs` ayuda a buscar otras.
- Un mint real con pago desde el navegador sigue siendo la prueba final tras un despliegue (ver [docs/operacion.md](../../docs/operacion.md#colecciones-de-prueba)).
