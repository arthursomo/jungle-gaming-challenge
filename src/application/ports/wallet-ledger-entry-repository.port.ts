import type { EntityManager } from '@mikro-orm/postgresql';
import { WalletLedgerEntry } from '../../domain/ledger/wallet-ledger-entry';

/**
 * Posição de "seek pagination" (createdAt, id) — não um OFFSET. `createdAt`
 * sozinho não é garantidamente único (dois lançamentos podem nascer no mesmo
 * milissegundo sob concorrência real), então o par inteiro é a chave de
 * corte: `WHERE (created_at, id) > (cursor.createdAt, cursor.id)`. É um tipo
 * de dados puro (não uma string opaca) de propósito — a CODIFICAÇÃO em
 * string opaca para o parâmetro `?cursor=` da API é responsabilidade da
 * camada HTTP (`src/interfaces/http`), não deste port: outra forma de expor
 * o mesmo port (ex.: um worker interno) não precisaria de string nenhuma.
 */
export interface LedgerCursor {
  createdAt: Date;
  id: string;
}

export interface FindByWalletIdOptions {
  limit?: number;
  /**
   * Retorna lançamentos estritamente APÓS esta posição (exclusivo).
   * `| undefined` explícito (não `?:` sozinho): o call site real no
   * controller é `query.cursor ? decodeLedgerCursor(query.cursor) :
   * undefined` — um ternário que produz `undefined` de propósito quando não
   * há cursor na requisição, o mesmo padrão já usado em
   * `referenceExternalTransactionId` no use case principal.
   */
  after?: LedgerCursor | undefined;
}

export interface WalletLedgerEntryRepositoryPort {
  /** Único método de escrita — não existe update()/delete() aqui de propósito (ver migration 0006). */
  insert(em: EntityManager, entry: WalletLedgerEntry): Promise<void>;

  findByWalletId(walletId: string, options?: FindByWalletIdOptions): Promise<WalletLedgerEntry[]>;
}

export const WALLET_LEDGER_ENTRY_REPOSITORY = Symbol('WALLET_LEDGER_ENTRY_REPOSITORY');
