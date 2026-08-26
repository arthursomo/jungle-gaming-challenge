import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { HttpInterfaceModule } from './interfaces/http/http.module';
import { HttpExceptionFilter } from './interfaces/http/common/http-exception.filter';
import { NoopAuthGuard } from './interfaces/http/auth/noop-auth.guard';

@Module({
  imports: [HttpInterfaceModule],
  providers: [
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    // Ver o comentário em NoopAuthGuard — decisão tomada de não implementar
    // autenticação (seção 8 do CLAUDE.md), registrada globalmente mesmo
    // sendo um no-op para deixar um ponto de extensão real, não implícito.
    { provide: APP_GUARD, useClass: NoopAuthGuard },
  ],
})
export class AppModule {}
