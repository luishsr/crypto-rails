import { createServer } from "node:http";
import type { ChainConfig } from "./core/derivation.js";
import { MemAddressStore } from "./io/addressStore.js";
import { WalletService } from "./service.js";

/**
 * Runnable entrypoint. Production transport is gRPC (connect-es) on :50054;
 * this HTTP/JSON shim wraps the SAME WalletService so the service runs offline
 * and the e2e walkthrough can curl it. Chain configs would come from a signed
 * config service / secrets manager (xpubs are public but integrity matters).
 */
const CHAINS = new Map<string, ChainConfig>([
  ["ethereum", { chain: "ethereum", family: "evm", coinType: 60, accountXpub: "xpub-eth-demo", addressPrefix: "0x" }],
  ["polygon", { chain: "polygon", family: "evm", coinType: 60, accountXpub: "xpub-poly-demo", addressPrefix: "0x" }],
  ["bitcoin", { chain: "bitcoin", family: "utxo", coinType: 0, accountXpub: "zpub-btc-demo", addressPrefix: "bc1" }],
]);

const svc = new WalletService(CHAINS, new MemAddressStore());
const addr = process.env["WALLET_GRPC_ADDR"] ?? ":50054";
const port = Number(addr.split(":").pop());

const server = createServer((reqHttp, res) => {
  const chunks: Buffer[] = [];
  reqHttp.on("data", (c: Buffer) => chunks.push(c));
  reqHttp.on("end", () => {
    void (async () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        if (reqHttp.url === "/health") return json(res, 200, { status: "ok" });
        if (reqHttp.url === "/v1/derive") {
          return json(res, 200, await svc.deriveDepositAddress(body));
        }
        if (reqHttp.url === "/v1/resolve") {
          return json(res, 200, await svc.resolveAddress(body.chain, body.address));
        }
        return json(res, 404, { error: "not found" });
      } catch (err) {
        return json(res, 400, { error: (err as Error).message });
      }
    })();
  });
});

function json(res: import("node:http").ServerResponse, code: number, payload: unknown): void {
  const data = JSON.stringify(payload);
  res.writeHead(code, { "content-type": "application/json" });
  res.end(data);
}

server.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`wallet service listening on :${port} (gRPC in prod)`);
});
