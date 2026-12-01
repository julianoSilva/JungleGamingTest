import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { WalletModule } from './modules/wallets/wallet.module';
import { WagerModule } from './modules/wagering/wager.module';
import { MetricsModule } from './shared/interfaces/metrics.module';

@Module({ imports: [HealthModule, WalletModule, WagerModule, MetricsModule] })
export class AppModule {}
