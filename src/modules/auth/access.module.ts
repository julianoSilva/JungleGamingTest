import { Module } from '@nestjs/common';
import { loadEnvironment } from '../../config/environment';
import { AuthorizationService } from './application/authorization-service';
import { PostgresAuthorizationStore } from './infrastructure/postgres-authorization-store';

@Module({ providers: [
  { provide: PostgresAuthorizationStore, useFactory: () => new PostgresAuthorizationStore(loadEnvironment().databaseUrl) },
  { provide: AuthorizationService, inject: [PostgresAuthorizationStore], useFactory: (store: PostgresAuthorizationStore) => new AuthorizationService(store) },
], exports: [AuthorizationService] })
export class AccessModule {}
