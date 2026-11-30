`entities.ts` maps five persistence records with MikroORM EntitySchema. DecimalType is explicitly configured in string mode. Domain hydration lives in `mappers.ts`; factories for new wager/outbox records initialize application scheduling metadata and must not overwrite loaded records during updates.

Call `createOrm()` once per process, fork an EntityManager per use case, and close the ORM during shutdown. The application bootstrap is not wired to persistence yet. Financial use cases must explicitly acquire the wallet lock and flush related rows in foreign-key order; scalar foreign keys deliberately avoid ORM object graphs.

Versioned SQL in `/migrations` is authoritative for constraints, triggers, and indexes. Do not use ORM schema generation to update this database. Wallet.version is managed by the domain rather than ORM automatic version increments.
