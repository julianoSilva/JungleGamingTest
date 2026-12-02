import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { WalletModule } from './modules/wallets/wallet.module';
import { WagerModule } from './modules/wagering/wager.module';
import { MetricsModule } from './shared/interfaces/metrics.module';
import { AuthModule } from './modules/auth/auth.module';

// AUTH-04 validates caller identities globally. AUTH-05 adds operation/resource permissions.
// The trusted SQS worker composes ProcessWager independently of HTTP authentication.
@Module({ imports: [AuthModule, HealthModule, WalletModule, WagerModule, MetricsModule] })
export class AppModule {}
