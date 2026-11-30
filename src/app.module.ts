import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { WalletModule } from './modules/wallets/wallet.module';

@Module({ imports: [HealthModule, WalletModule] })
export class AppModule {}
