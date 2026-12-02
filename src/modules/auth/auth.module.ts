import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { loadAuthEnvironment } from './auth-environment';
import { JwtAuthenticator } from './infrastructure/jwt-authenticator';
import { AuthenticationGuard } from './interfaces/authentication-guard';
import { AccessModule } from './access.module';
import { AuthorizationGuard } from './interfaces/authorization-guard';

@Module({ imports: [AccessModule], providers: [{ provide: JwtAuthenticator, useFactory: () => new JwtAuthenticator(loadAuthEnvironment()) },
  { provide: APP_GUARD, useClass: AuthenticationGuard }, { provide: APP_GUARD, useClass: AuthorizationGuard }] })
export class AuthModule {}
