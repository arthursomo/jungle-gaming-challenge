import { BadRequestException } from '@nestjs/common';
import { LedgerCursor } from '../../../application/ports/wallet-ledger-entry-repository.port';

/**
 * Codificação/decodificação do parâmetro `?cursor=` (seção 9: "cursor
 * estável e opaco"). O port fala em `LedgerCursor` (um objeto tipado); só a
 * borda HTTP precisa transformar isso numa string que sobrevive a ir e
 * voltar de um cliente — por isso este utilitário vive aqui, não no port.
 * base64url em vez de base64 puro: sem `+`/`/`, então o valor é seguro para
 * colar direto numa query string sem escaping adicional.
 */
export function encodeLedgerCursor(cursor: LedgerCursor): string {
  const payload = JSON.stringify({ createdAt: cursor.createdAt.toISOString(), id: cursor.id });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

/**
 * Lança 400 (não um `DomainError`) para cursor malformado — decodificar um
 * parâmetro de paginação é uma preocupação de borda HTTP, não uma regra de
 * negócio; não pertence à hierarquia de `DomainError` (seção 4), que é
 * reservada para violações de regras financeiras/de domínio.
 */
export function decodeLedgerCursor(raw: string): LedgerCursor {
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as { createdAt?: unknown; id?: unknown };

    if (typeof parsed.createdAt !== 'string' || typeof parsed.id !== 'string') {
      throw new Error('missing createdAt/id');
    }

    const createdAt = new Date(parsed.createdAt);
    if (Number.isNaN(createdAt.getTime())) {
      throw new Error('invalid createdAt');
    }

    return { createdAt, id: parsed.id };
  } catch {
    throw new BadRequestException({ failureCode: 'INVALID_CURSOR', message: `Malformed cursor: "${raw}"` });
  }
}
