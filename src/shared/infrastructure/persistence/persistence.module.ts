import { Inject, Injectable, Module, type OnModuleDestroy } from '@nestjs/common';
import { MikroORM } from '@mikro-orm/postgresql';
import { createOrm } from './orm';

@Injectable()
class PersistenceLifecycle implements OnModuleDestroy {
  constructor(@Inject(MikroORM) private readonly orm: MikroORM) {}
  async onModuleDestroy() { await this.orm.close(true); }
}

@Module({
  providers: [{ provide: MikroORM, useFactory: () => createOrm() }, PersistenceLifecycle],
  exports: [MikroORM],
})
export class PersistenceModule {}
