import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  // `bufferLogs: true` + `app.useLogger()` abaixo é o par documentado pelo
  // próprio nestjs-pino (confirmado em `NestApplicationContext.useLogger()`,
  // não a doc): sem isso, os logs de bootstrap do Nest (antes do
  // `LoggerModule` estar pronto) sairiam pelo `ConsoleLogger` padrão, e só
  // os logs DEPOIS de `useLogger()` virariam JSON — uma mudança de formato
  // no meio do boot. Com o buffer, tudo sai formatado da mesma forma.
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  // Substitui o `Logger` global do Nest pelo do nestjs-pino — como
  // `Logger.log()/error()/...` de QUALQUER `new Logger(contexto)` já
  // existente no código (consumer, workers, use cases) delega para uma
  // referência ESTÁTICA compartilhada (confirmado lendo
  // `@nestjs/common/services/logger.service.js`), isso faz todo log já
  // escrito no projeto virar JSON estruturado sem tocar em nenhum desses
  // arquivos.
  app.useLogger(app.get(Logger));

  // whitelist+forbidNonWhitelisted: um provedor mandando campo extra no
  // payload é rejeitado com 400 explícito, não silenciosamente ignorado —
  // mais fácil de depurar do lado de quem integra do que descobrir depois
  // que um campo nunca foi lido.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));

  // Sem isso, o Nest nunca escuta SIGTERM/SIGINT para repassar aos
  // `onApplicationShutdown()` dos providers — o consumer SQS
  // (`WagerTransactionsConsumer`) depende disso para parar de pegar lotes
  // novos e esperar o lote em andamento terminar antes do processo sair
  // (seção 10 do desafio: "em SIGTERM, concluir mensagens em andamento").
  app.enableShutdownHooks();

  const port = Number(process.env['PORT'] ?? 3000);
  await app.listen(port);
}

void bootstrap();
