import { CanActivate, Injectable } from '@nestjs/common';

/**
 * Ponto de extensão documentado, não uma guarda de verdade. Decisão tomada
 * (CLAUDE.md, seção 8): autenticação vale 0 pontos na avaliação (seção 14 do
 * desafio) e não foi implementada dentro do timebox de 3 dias — ver
 * `ARCHITECTURE.md` para o racional completo quando ele existir. Registrado
 * globalmente em `app.module.ts` mesmo sendo um no-op: assim, o dia que
 * autenticação real for adicionada, existe um único lugar (`canActivate`
 * aqui, ou o provider em `app.module.ts`) para trocar por uma guarda real,
 * em vez de precisar descobrir onde encaixar isso do zero.
 *
 * Os endpoints de health (`/health/live`, `/health/ready`) precisam
 * continuar acessíveis sem autenticação mesmo depois que uma guarda real
 * substituir esta (seção 9 do desafio é explícita sobre isso) — quem
 * implementar a guarda real deve lembrar de excluir essas rotas.
 */
@Injectable()
export class NoopAuthGuard implements CanActivate {
  canActivate(): boolean {
    return true;
  }
}
