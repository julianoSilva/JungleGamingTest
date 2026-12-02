import { Module } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { PersistenceModule } from '../../shared/infrastructure/persistence/persistence.module';
import { HttpModule } from '../../shared/interfaces/http.module';
import { ProcessWager } from './application/process-wager';
import { WAGER_TRANSACTION_READER } from './application/wager-transaction-reader';
import { PostgresWagerProcessingStore } from './infrastructure/postgres-wager-processing-store';
import { PostgresWagerTransactionReader } from './infrastructure/postgres-wager-transaction-reader';
import { WagerController } from './interfaces/wager-controller';
import { metrics } from '../../shared/infrastructure/observability/metrics';
import { AccessModule } from '../auth/access.module';

@Module({ imports: [PersistenceModule, HttpModule, AccessModule], controllers: [WagerController], providers: [
  { provide: ProcessWager, inject: [MikroORM], useFactory: (orm: MikroORM) => new ProcessWager(new PostgresWagerProcessingStore(orm), undefined, metrics) },
  { provide: WAGER_TRANSACTION_READER, inject: [MikroORM], useFactory: (orm: MikroORM) => new PostgresWagerTransactionReader(orm) },
] })
export class WagerModule {}
