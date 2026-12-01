import { Module } from '@nestjs/common';
import { HealthModule } from './health/health.module';
import { WalletModule } from './modules/wallets/wallet.module';
import { WagerModule } from './modules/wagering/wager.module';

@Module({ imports: [HealthModule, WalletModule, WagerModule] })
export class AppModule {}
