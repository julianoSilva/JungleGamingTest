import { Module } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { PersistenceModule } from '../../shared/infrastructure/persistence/persistence.module';
import { WalletService } from './application/wallet-service';
import { PostgresWalletStore } from './infrastructure/postgres-wallet-store';
import { WalletController } from './interfaces/wallet-controller';
import { HttpModule } from '../../shared/interfaces/http.module';

@Module({
  imports: [PersistenceModule, HttpModule], controllers: [WalletController],
  providers: [{ provide: WalletService, inject: [MikroORM],
    useFactory: (orm: MikroORM) => new WalletService(new PostgresWalletStore(orm)) }],
})
export class WalletModule {}
