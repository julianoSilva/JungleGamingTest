`entities.ts` maps five persistence records with MikroORM EntitySchema. DecimalType is explicitly configured in string mode. Domain hydration lives in `mappers.ts`; factories for new wager/outbox records initialize application scheduling metadata and must not overwrite loaded records during updates.

`PersistenceModule` initializes one ORM per API process and closes it during shutdown. Each wallet operation uses a forked EntityManager. Financial use cases must explicitly acquire the wallet lock and flush related rows in foreign-key order; scalar foreign keys deliberately avoid ORM object graphs. Wallet creation uses one SQL transaction and flushes the wallet, opening transaction, and ledger/outbox in that order.

Versioned SQL in `/migrations` is authoritative for constraints, triggers, and indexes. Do not use ORM schema generation to update this database. Wallet.version is managed by the domain rather than ORM automatic version increments.
