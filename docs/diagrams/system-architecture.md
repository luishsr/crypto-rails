# System Architecture — single canonical view

> One diagram of **every** component in Crypto Rails and how they connect:
> external actors, blockchains, on-chain contracts, the RPC layer, the async
> TypeScript services, the isolated custody boundary, the Go system of record,
> and the event backbone + data stores. For the narrower C4 container view and
> the two core flows, see [`../architecture/00-overview.md`](../architecture/00-overview.md).

## Legend

| Edge | Meaning |
|---|---|
| `──▶` solid | Synchronous request/reply — **gRPC** or **HTTP/JSON-RPC** |
| `══▶` thick | Asynchronous **Kafka** event (past-tense fact) |
| `┈┈▶` dotted | **On-chain** value movement / contract interaction |
| `───` plain | Backing store attachment (Redis/Postgres) |

## The diagram

A pre-rendered PNG (`system-architecture.png`, used as the README hero) is kept
alongside this file. The Mermaid source below is the source of truth — re-render
the PNG after any edit with [`scripts/render-diagrams.sh`](../../scripts/render-diagrams.sh)
(uses the `mermaid-cli` Docker image; no local install needed).

![Crypto Rails full system architecture](system-architecture.png)

<details><summary>Mermaid source</summary>

```mermaid
flowchart LR
  %% ===================== External actors =====================
  subgraph actorsG["External actors"]
    CUST["Customer app"]
    BANK["Fiat core-banking<br/>banking API"]
    OPS["Custody operators<br/>warm/cold approvers"]
  end

  %% ===================== Blockchains =====================
  subgraph chainsG["Blockchains"]
    EVM["EVM chains<br/>Ethereum · BSC · Polygon"]
    UTXO["UTXO chains<br/>Bitcoin · Litecoin"]
  end

  %% ===================== On-chain contracts (Solidity) =====================
  subgraph onchainG["On-chain contracts · Solidity"]
    FWD["DepositForwarder<br/>+ ForwarderFactory · CREATE2"]
    DISB["BatchDisburser<br/>onlyHotWallet · per-call cap"]
    TOK["RailsToken ERC-20 + permit<br/>RailsNFT ERC-721"]
  end

  %% ===================== RPC layer =====================
  subgraph rpcG["RPC layer"]
    NG["node-gateway<br/>failover · health · hedging · consistency guard"]
    SELF["Self-hosted nodes<br/>geth/erigon · bitcoind"]
    PROV["Managed RPC<br/>Infura · Alchemy · QuickNode"]
  end

  %% ===================== Async orchestration (TypeScript) =====================
  subgraph asyncG["Async orchestration · TypeScript"]
    IDX["chain-indexer<br/>reorgs · finality · dropped tx"]
    ORCH["crypto-orchestrator<br/>deposit/withdrawal sagas · batching"]
    GAS["gas-oracle<br/>EIP-1559 · UTXO coin selection"]
    WAL["wallet<br/>address derive · resolve"]
  end

  %% ===================== Custody boundary (isolated) =====================
  subgraph custodyG["Custody boundary · isolated"]
    SIGN["signing-service<br/>policy engine · hot/warm/cold"]
    MPC["MPC cluster<br/>threshold ECDSA · hot/warm"]
    HSM["HSM<br/>cold · air-gapped"]
  end

  %% ===================== System of record (Go) =====================
  subgraph coreG["System of record · Go"]
    LED["ledger-core<br/>double-entry · ACID · gRPC"]
  end

  %% ===================== Event backbone & data =====================
  subgraph dataG["Event backbone & data"]
    BUS{{"Kafka / MSK<br/>chain.* · withdrawal.* · signing.* · ledger.*"}}
    PG[("PostgreSQL<br/>immutable ledger")]
    RD[("Redis<br/>addr map · nonces · saga state · velocity")]
    LAKE[("Data lake<br/>bronze · silver · gold")]
  end

  %% --------- Chain observation (sync RPC) ---------
  EVM <--> NG
  UTXO <--> NG
  NG --> SELF
  NG --> PROV
  NG -- "JSON-RPC reads" --> IDX
  NG -- "fees / heads" --> GAS

  %% --------- Deposit path ---------
  EVM -. "inbound funds" .-> FWD
  FWD -. "auto-sweep to omnibus" .-> EVM
  TOK -. "Transfer logs" .-> IDX
  IDX -- "ResolveAddress · gRPC" --> WAL
  IDX == "chain.deposit.* / chain.reorg.detected" ==> BUS

  %% --------- Orchestration ---------
  BUS == "deposit + withdrawal events" ==> ORCH
  ORCH -- "Reserve / Commit / PostTransaction · gRPC" --> LED
  ORCH -- "Sign / RequestApproval · gRPC" --> SIGN
  ORCH -- "estimate fee / select UTXOs · HTTP" --> GAS
  ORCH -- "broadcast signed tx" --> NG
  ORCH == "withdrawal.signed/broadcast/confirmed/failed" ==> BUS

  %% --------- Custody ---------
  OPS -- "approve quorum" --> SIGN
  SIGN --> MPC
  SIGN --> HSM
  SIGN == "signing.approval.granted" ==> BUS
  SIGN -. "signed batch tx" .-> DISB
  DISB -. "payouts" .-> EVM

  %% --------- Ledger, CDC & lake ---------
  LED --> PG
  LED == "outbox CDC · ledger.posting.recorded" ==> BUS
  BUS == "CDC sink" ==> LAKE
  PG -. "logical replication" .-> LAKE

  %% --------- Hot-state stores ---------
  WAL --- RD
  IDX --- RD
  ORCH --- RD
  SIGN --- RD

  %% --------- Users / fiat core ---------
  CUST --> BANK
  BANK -- "withdrawal.requested" --> BUS
  BANK -- "GetBalance · gRPC" --> LED

  %% --------- Contract governance (out-of-band) ---------
  classDef contract fill:#fff3e0,stroke:#e8821a,color:#7a4a00;
  classDef store fill:#eef2ff,stroke:#4f5bd5,color:#1e2370;
  classDef custody fill:#fde8e8,stroke:#c0392b,color:#6b1410;
  class FWD,DISB,TOK contract;
  class PG,RD,LAKE store;
  class SIGN,MPC,HSM custody;
```

</details>

## Reading the diagram

- **Left to right is "outside to inside":** untrusted chains → RPC mediation →
  async observation/orchestration → the isolated custody boundary and the Go
  system of record on the right.
- **The custody boundary** (red) is deliberately small and isolated: only
  `signing-service` touches keys, and it owns policy, so compromising any async
  service cannot mint a withdrawal ([ADR-0011](../adr/0011-signing-policy-and-failsafes.md)).
- **Every value movement is two-sided:** a deposit is observed (`chain.deposit.*`)
  but only credited as spendable after finality; a withdrawal is `Reserve`d in
  the ledger *before* it is signed or broadcast, then `Commit`ted on confirmation
  — so value never moves on a single unconfirmed signal.
- **The only writer to value is `ledger-core`**, and its outbox streams every
  posting to the data lake via CDC, giving analytics/compliance a faithful,
  append-only copy without querying the hot ledger.

See [`../architecture/04-microservices.md`](../architecture/04-microservices.md)
for each component in depth and [`../architecture/05-event-processing.md`](../architecture/05-event-processing.md)
for the full topic catalog.
