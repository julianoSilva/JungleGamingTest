import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { WalletModule } from './modules/wallets/wallet.module';
import { WagerModule } from './modules/wagering/wager.module';
import { MetricsModule } from './shared/interfaces/metrics.module';

// Deferred authentication extension point (docs/AUTHENTICATION_BOUNDARY.md):
// wire a Keycloak-backed ProviderIdentityPort into HTTP guards for WalletModule
// and WagerModule before their handlers, including reads and idempotent replays.
// Keep HealthModule public; define metrics access in AUTH-01. The trusted SQS
// worker composes ProcessWager separately. No identity enforcement is active yet.
@Module({ imports: [HealthModule, WalletModule, WagerModule, MetricsModule] })
export class AppModule {}
