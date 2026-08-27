import { randomUUID } from 'node:crypto';
import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { HttpInterfaceModule } from './interfaces/http/http.module';
import { MessagingModule } from './infrastructure/messaging/messaging.module';
import { WorkersModule } from './infrastructure/workers/workers.module';
import { HttpExceptionFilter } from './interfaces/http/common/http-exception.filter';
import { NoopAuthGuard } from './interfaces/http/auth/noop-auth.guard';

@Module({
  imports: [
    // Seção 12 (obrigatório): logs estruturados em JSON. `LoggerModule` é
    // `@Global()` internamente (confirmado lendo `LoggerModule.js`, não a
    // doc) — importar UMA vez aqui já disponibiliza `Logger`/`PinoLogger`
    // via DI em qualquer módulo/controller do app, sem precisar reimportar.
    LoggerModule.forRoot({
      pinoHttp: {
        // `.env.example` já documentava `LOG_LEVEL` desde antes desta sessão,
        // mas nada no código o lia — logger nenhum existia ainda para
        // consumi-lo. Agora que existe, honra-o (default `info` se ausente).
        level: process.env['LOG_LEVEL'] ?? 'info',
        // `genReqId` padrão do pino-http é um contador inteiro reiniciado a
        // cada processo — com 3+ réplicas rodando (seção 8), duas
        // requisições em instâncias diferentes colidiriam no mesmo id,
        // quebrando a correlação que este campo existe para dar. Honra um
        // `x-correlation-id` de entrada (propagação entre serviços, se um
        // dia existir um chamador upstream) e cai para `randomUUID()` —
        // único por requisição e por processo.
        genReqId: (req) => (req.headers['x-correlation-id'] as string | undefined) ?? randomUUID(),
        // Renomeia o campo padrão do pino-http (`reqId`) para `correlationId`
        // — o nome exato que a seção 12 pede, em vez de inventar um segundo
        // campo redundante.
        customAttributeKeys: { reqId: 'correlationId' },
        // Sem isso, TODO log emitido durante o processamento de uma
        // requisição (qualquer `new Logger(contexto).log()` já existente no
        // código, via o contexto ambiente do AsyncLocalStorage que
        // `LoggerModule` estabelece) carregaria o objeto `req` INTEIRO
        // (headers, url, IP) de novo em cada linha — confirmado lendo
        // `pino-http/logger.js`: sem `quietReqLogger`, o logger vinculado ao
        // request é `logger.child({req})`, não `logger.child({correlationId})`.
        // Com `true`, esse logger ambiente fica só com `{correlationId}` —
        // enxuto — enquanto a linha dedicada de "request completed" (que usa
        // um logger SEPARADO, não afetado por esta opção) continua com
        // método/url/status/responseTime completos.
        quietReqLogger: true,
        // Nenhum dado sensível hoje (NoopAuthGuard, seção 8 do CLAUDE.md),
        // mas mascarar aqui é defesa em profundidade barata — e o serializer
        // padrão do pino-http já NÃO inclui o corpo da requisição (só
        // método/url/headers/status), então nenhum payload financeiro
        // (`money`, saldo) vaza no log automático de request/response.
        redact: ['req.headers.authorization', 'req.headers.cookie'],
      },
    }),
    HttpInterfaceModule,
    MessagingModule,
    WorkersModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
    // Ver o comentário em NoopAuthGuard — decisão tomada de não implementar
    // autenticação (seção 8 do CLAUDE.md), registrada globalmente mesmo
    // sendo um no-op para deixar um ponto de extensão real, não implícito.
    { provide: APP_GUARD, useClass: NoopAuthGuard },
  ],
})
export class AppModule {}
