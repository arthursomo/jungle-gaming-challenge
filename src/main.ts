import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { AppModule } from './app.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);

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
