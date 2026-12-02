import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { loadAuthEnvironment } from './auth-environment';
import { JwtAuthenticator } from './infrastructure/jwt-authenticator';
import { AuthenticationGuard } from './interfaces/authentication-guard';

@Module({ providers: [{ provide: JwtAuthenticator, useFactory: () => new JwtAuthenticator(loadAuthEnvironment()) },
  { provide: APP_GUARD, useClass: AuthenticationGuard }] })
export class AuthModule {}
