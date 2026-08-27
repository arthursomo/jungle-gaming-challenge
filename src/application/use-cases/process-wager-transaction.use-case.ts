import { Inject, Injectable, Logger } from '@nestjs/common';
import { EntityManager, UniqueConstraintViolationException } from '@mikro-orm/postgresql';
import { Money } from '../../domain/money/money';
import { Wallet } from '../../domain/wallet/wallet';
import { LedgerDirection } from '../../domain/ledger/wallet-ledger-entry';
import {
  WagerTransaction,
  WagerTransactionKind,
  WagerTransactionStatus,
} from '../../domain/wager-transaction/wager-transaction';
import { FailureCode } from '../../domain/wager-transaction/failure-code';
import {
  computeCanonicalPayloadHash,
  HashableWagerTransactionPayload,
} from '../../domain/wager-transaction/payload-hash';
import { InsufficientBalanceError, WalletCurrencyMismatchError } from '../../domain/wallet/wallet.errors';
import { EventContext } from '../../domain/messaging/integration-event';
import { OutboxMessage } from '../../domain/messaging/outbox-message';
import {
  WagerTransactionFailed,
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from '../../domain/messaging/events';
// `import type` é obrigatório aqui, não estilo — com `emitDecoratorMetadata`
// ativo (tsconfig), um parâmetro de construtor decorado (`@Inject(...)`)
// precisa que o transpilador saiba, sem ambiguidade, que o TIPO da interface
// não existe em runtime. Um `import` comum da interface, batendo com um
// parâmetro decorado, faz o transpilador do Bun manter uma referência de
// valor para `design:paramtypes` que nunca existiu (interfaces são apagadas
// na compilação) — o import sobrevive no JS emitido e quebra com "Export
// named '...Port' not found" ao rodar. Descoberto rodando `bun test` de
// verdade, não por inspeção: `tsc --noEmit` não pega isso, porque só
// type-checa, não reproduz a transpilação de runtime do Bun.
import { WALLET_REPOSITORY } from '../ports/wallet-repository.port';
import type { WalletRepositoryPort } from '../ports/wallet-repository.port';
import { WAGER_TRANSACTION_REPOSITORY } from '../ports/wager-transaction-repository.port';
import type { WagerTransactionRepositoryPort } from '../ports/wager-transaction-repository.port';
import { WALLET_LEDGER_ENTRY_REPOSITORY } from '../ports/wallet-ledger-entry-repository.port';
import type { WalletLedgerEntryRepositoryPort } from '../ports/wallet-ledger-entry-repository.port';
import { OUTBOX_MESSAGE_REPOSITORY } from '../ports/outbox-message-repository.port';
import type { OutboxMessageRepositoryPort } from '../ports/outbox-message-repository.port';
import { MetricsService } from '../../infrastructure/observability/metrics.service';

/**
 * OPENING é o único kind que `WagerTransaction.create()` recusa (ver
 * `EXTERNALLY_SUBMITTABLE_KINDS`). Em vez de checar isso em runtime aqui
 * também, restringimos o TIPO do comando — assim um controller HTTP ou
 * consumer SQS que tentasse montar um comando com `kind: OPENING` nem
 * compilaria. O `throw` dentro de `create()` continua existindo como defesa
 * em profundidade (um bug real chegaria lá como erro não tratado, não como
 * um resultado de rejeição de negócio — é exatamente esse o contrato: erro
 * de programação do chamador, não algo que um provedor externo possa
 * desencadear legitimamente).
 */
export type ExternallySubmittableWagerTransactionKind = Exclude<WagerTransactionKind, WagerTransactionKind.Opening>;

export interface ProcessWagerTransactionCommand {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: ExternallySubmittableWagerTransactionKind;
  money: Money;
  /**
   * `string | undefined` explícito, não `?:` sozinho — o call site real (o
   * controller/consumer) produz `undefined` de propósito via
   * `kind === REFUND/ROLLBACK ? refId : undefined`, o mesmo padrão já
   * documentado em `WagerTransaction.create()` e em `HashableWagerTransactionPayload`.
   */
  referenceExternalTransactionId?: string | undefined;
  correlationId: string;
  causationId?: string | undefined;
}

/**
 * `outcome` (não `kind`, que já significa outra coisa em `WagerTransactionKind`
 * neste domínio) discrimina os 8 desfechos possíveis do algoritmo da seção 5:
 * os 4 primeiros persistem uma WagerTransaction nova; os 2 seguintes são
 * caminhos de idempotência que não tocam o banco de novo; os 2 últimos são
 * validação de wallet, anteriores a qualquer persistência.
 *
 * `failed` é distinto de `rejected`: `rejected` é uma regra de NEGÓCIO (saldo
 * insuficiente, referência inválida — o provedor fez algo que a regra não
 * permite); `failed` é um erro inesperado — bug, invariante violada, algo que
 * não deveria acontecer — capturado e registrado como `FAILED`
 * (`FailureCode.InfrastructurePermanentFailure`) em vez de deixar a exceção
 * propagar sem deixar rastro. Ver `resolveAndApply()`.
 */
export type ProcessWagerTransactionResult =
  | { outcome: 'processed'; transaction: WagerTransaction }
  | { outcome: 'rejected'; transaction: WagerTransaction; failureCode: FailureCode }
  | { outcome: 'failed'; transaction: WagerTransaction; failureCode: FailureCode }
  | { outcome: 'pendingReference'; transaction: WagerTransaction }
  | { outcome: 'idempotentReplay'; transaction: WagerTransaction }
  | { outcome: 'idempotencyConflict'; idempotencyKey: string }
  | { outcome: 'walletNotFound'; walletId: string }
  | { outcome: 'walletPlayerMismatch'; walletId: string; playerId: string };

function toHashablePayload(command: ProcessWagerTransactionCommand): HashableWagerTransactionPayload {
  return {
    providerId: command.providerId,
    externalTransactionId: command.externalTransactionId,
    playerId: command.playerId,
    walletId: command.walletId,
    roundId: command.roundId,
    gameId: command.gameId,
    kind: command.kind,
    money: command.money.toJSON(),
    referenceExternalTransactionId: command.referenceExternalTransactionId,
  };
}

/**
 * Caso de uso central do sistema (CLAUDE.md, seção 5) — o único lugar onde o
 * fluxo HTTP e o consumer SQS convergem (seção 10 do desafio exige
 * explicitamente reaproveitar o mesmo use case pelas duas entradas).
 *
 * Injeta a `EntityManager` raiz diretamente (mesmo padrão já usado pelos
 * repositórios) e abre sua própria fronteira transacional via
 * `em.transactional()` — nenhum repositório abre transação própria.
 */
@Injectable()
export class ProcessWagerTransactionUseCase {
  private readonly logger = new Logger(ProcessWagerTransactionUseCase.name);

  constructor(
    private readonly em: EntityManager,
    @Inject(WALLET_REPOSITORY) private readonly walletRepository: WalletRepositoryPort,
    @Inject(WAGER_TRANSACTION_REPOSITORY)
    private readonly wagerTransactionRepository: WagerTransactionRepositoryPort,
    @Inject(WALLET_LEDGER_ENTRY_REPOSITORY)
    private readonly ledgerRepository: WalletLedgerEntryRepositoryPort,
    @Inject(OUTBOX_MESSAGE_REPOSITORY) private readonly outboxRepository: OutboxMessageRepositoryPort,
    private readonly metrics: MetricsService,
  ) {}

  /**
   * Wrapper fino só de instrumentação (seção 12): mede a duração inteira de
   * `doExecute()` (todos os desfechos, não só o caminho feliz) e incrementa
   * o contador de status por `outcome` uma única vez, num só lugar, em vez
   * de espalhar chamadas de métrica em cada `return` de `doExecute()`. O
   * `kind` do label vem sempre de `command.kind` (a entrada), não do
   * `transaction.kind` do resultado — alguns desfechos (`idempotencyConflict`,
   * `walletNotFound`, `walletPlayerMismatch`) nunca chegam a ter uma
   * `WagerTransaction` para ler o kind de.
   */
  async execute(command: ProcessWagerTransactionCommand): Promise<ProcessWagerTransactionResult> {
    const startedAtMs = Date.now();
    const result = await this.doExecute(command);
    this.metrics.observeProcessingDurationSeconds(result.outcome, (Date.now() - startedAtMs) / 1000);
    this.metrics.incrementProcessed(result.outcome, command.kind);
    if (result.outcome === 'idempotentReplay') {
      this.metrics.incrementDuplicate('idempotency_key');
    }
    this.logOutcome(command, result);
    return result;
  }

  /**
   * Seção 12: `correlationId`/`transactionId`/`walletId`/`providerId`
   * correlacionados num único ponto, para os desfechos que valem a pena
   * rastrear — nunca `command.money` (valor financeiro) nem o payload
   * inteiro. `processed`/`idempotentReplay` ficam de propósito silenciosos
   * aqui: são o caminho feliz de alta frequência (toda BET/WIN/LOSS bem-
   * sucedida passaria por aqui), já coberto por `wager_transactions_processed_total`
   * e pelo `correlationId` do log de acesso HTTP automático (pino-http) —
   * logar um evento de negócio POR TRANSAÇÃO processada geraria volume sem
   * sinal extra. Os demais desfechos SÃO decisões/anomalias que valem uma
   * linha própria.
   */
  private logOutcome(command: ProcessWagerTransactionCommand, result: ProcessWagerTransactionResult): void {
    const context = {
      correlationId: command.correlationId,
      providerId: command.providerId,
      walletId: command.walletId,
      ...('transaction' in result ? { transactionId: result.transaction.id } : {}),
    };

    switch (result.outcome) {
      case 'rejected':
        this.logger.warn({ ...context, failureCode: result.failureCode }, 'Wager transaction rejected');
        break;
      case 'failed':
        // `.error()`, não `.warn()` como `rejected` — isto é um bug ou uma
        // falha de infraestrutura genuína, não uma regra de negócio comum.
        // Vale investigação, não só métrica.
        this.logger.error({ ...context, failureCode: result.failureCode }, 'Wager transaction failed unexpectedly');
        break;
      case 'pendingReference':
        this.logger.log(context, 'Wager transaction awaiting reference resolution');
        break;
      case 'idempotencyConflict':
        this.logger.warn(context, 'Idempotency-Key reused with a different payload');
        break;
      case 'walletNotFound':
        this.logger.warn(context, 'Wallet not found for wager transaction');
        break;
      case 'walletPlayerMismatch':
        this.logger.warn(context, 'Wallet does not belong to the submitting player');
        break;
      case 'processed':
      case 'idempotentReplay':
        break;
    }
  }

  private async doExecute(command: ProcessWagerTransactionCommand): Promise<ProcessWagerTransactionResult> {
    const payloadHash = computeCanonicalPayloadHash(toHashablePayload(command));

    // Fast path (fora de transação): otimização, não a garantia real — evita
    // travar a wallet à toa para um replay já conhecido. A garantia real é a
    // constraint UNIQUE em idempotency_key, resolvida no catch abaixo.
    const replay = await this.checkIdempotency(command.idempotencyKey, payloadHash);
    if (replay) {
      return replay;
    }

    try {
      // `clear: true` é necessário porque injetamos a `EntityManager` RAIZ
      // (compartilhada via DI singleton), não um fork já isolado. Para
      // requisições HTTP, `PersistenceModule` registra o middleware
      // `RequestContext` do MikroORM (ver comentário em `wallet.repository.ts`),
      // que já cobriria isso — mas este use case é chamado IGUALMENTE pelo
      // consumer SQS e pelo worker de PENDING_REFERENCE (seção 10 exige
      // reusar o mesmo use case pelas duas entradas), nenhum dos quais roda
      // dentro desse middleware. `clear: true` torna o use case correto por
      // si só sob concorrência real, sem depender de quem o chama ter
      // configurado o contexto certo — a doc do próprio `transactional()`
      // (`EntityManager.js`) é explícita que reusar uma instância raiz sem
      // isso não tem isolamento garantido. É a alternativa oficialmente
      // documentada a forkar manualmente — e evita repetir o problema da
      // lição 6.2 (`em.fork()` + `begin()/commit()` manual já produziu
      // resultados inconsistentes numa investigação anterior deste projeto).
      return await this.em.transactional(
        (trxEm) => this.processWithinTransaction(trxEm, command, payloadHash),
        { clear: true },
      );
    } catch (error) {
      if (!(error instanceof UniqueConstraintViolationException)) {
        throw error;
      }
      this.metrics.incrementLockConflict('wager_transaction');

      // A corrida real (seção 9): duas requisições concorrentes com a mesma
      // idempotency_key (ou o mesmo par provider+externalTransactionId)
      // chegam ambas ao INSERT; o Postgres deixa só uma passar. A transação
      // perdedora já sofreu ROLLBACK automático (é assim que `transactional()`
      // reage a uma exceção do callback) — refazemos a checagem de
      // idempotência FORA de uma transação nova, porque agora a linha da
      // vencedora já está commitada e visível.
      const replayAfterRace = await this.checkIdempotency(command.idempotencyKey, payloadHash);
      if (!replayAfterRace) {
        // Violação de UNIQUE que não é a corrida esperada (outra constraint,
        // bug real) — não temos um resultado de negócio para devolver.
        throw error;
      }
      return replayAfterRace;
    }
  }

  private async checkIdempotency(
    idempotencyKey: string,
    payloadHash: string,
  ): Promise<ProcessWagerTransactionResult | null> {
    const existing = await this.wagerTransactionRepository.findByIdempotencyKey(idempotencyKey);
    if (!existing) {
      return null;
    }

    return existing.matchesPayload(payloadHash)
      ? { outcome: 'idempotentReplay', transaction: existing }
      : { outcome: 'idempotencyConflict', idempotencyKey };
  }

  private async processWithinTransaction(
    trxEm: EntityManager,
    command: ProcessWagerTransactionCommand,
    payloadHash: string,
  ): Promise<ProcessWagerTransactionResult> {
    const wallet = await this.walletRepository.findByIdForUpdate(trxEm, command.walletId);
    if (!wallet) {
      // Sem FK satisfeita não há como inserir a WagerTransaction mesmo — nem
      // tentamos; retornamos antes de qualquer `create()`.
      return { outcome: 'walletNotFound', walletId: command.walletId };
    }
    if (wallet.playerId !== command.playerId) {
      return { outcome: 'walletPlayerMismatch', walletId: command.walletId, playerId: command.playerId };
    }

    const transaction = WagerTransaction.create({
      providerId: command.providerId,
      externalTransactionId: command.externalTransactionId,
      idempotencyKey: command.idempotencyKey,
      payloadHash,
      walletId: command.walletId,
      playerId: command.playerId,
      roundId: command.roundId,
      gameId: command.gameId,
      kind: command.kind,
      money: command.money,
      referenceExternalTransactionId: command.referenceExternalTransactionId,
    });

    const eventContext: EventContext = {
      correlationId: command.correlationId,
      causationId: command.causationId,
    };

    return this.resolveAndApply(trxEm, wallet, transaction, eventContext);
  }

  /**
   * Reprocessamento de uma `WagerTransaction` já existente, em
   * `PENDING_REFERENCE` (seção 7.1) — chamado pelo
   * `PendingReferenceReprocessorWorker`, nunca pela entrada HTTP/SQS
   * diretamente. Diferente de `execute()`, este método NÃO abre sua própria
   * transação: o worker já reivindicou a linha via `claimDuePendingReferences`
   * (`FOR UPDATE SKIP LOCKED`) dentro de uma transação própria, e precisa
   * fazer a tentativa de resolução DENTRO dessa mesma transação — abrir uma
   * segunda transação aqui (mesmo com `{ clear: true }`, que forka um
   * contexto isolado) tentaria travar a MESMA linha já travada pelo worker
   * numa conexão diferente, uma receita de deadlock (a transação externa
   * nunca libera o lock até este método retornar; a interna ficaria esperando
   * por ele indefinidamente).
   *
   * `expired` é decidido pelo worker (política de TTL/tentativas — seção 7.1
   * deixa a critério de quem implementa), não por este use case: resolver
   * referência não sabe, e não deveria saber, há quanto tempo ou quantas
   * vezes já se tentou.
   */
  async retryPendingReference(
    trxEm: EntityManager,
    wallet: Wallet,
    transaction: WagerTransaction,
    eventContext: EventContext,
    options: { expired: boolean },
  ): Promise<ProcessWagerTransactionResult> {
    if (options.expired) {
      return this.persistRejected(trxEm, transaction, FailureCode.ReferenceNotFound, eventContext);
    }
    return this.resolveAndApply(trxEm, wallet, transaction, eventContext);
  }

  /**
   * Núcleo compartilhado entre `execute()` (transação nova, recém-criada em
   * memória) e `retryPendingReference()` (transação já existente, carregada
   * do banco em `PENDING_REFERENCE`). Só um wrapper de captura — a lógica de
   * negócio real vive em `attemptResolveAndApply()`.
   *
   * Qualquer erro que escape dali NÃO é um dos dois já traduzidos por
   * `translateBalanceError()` (esses viram `persistRejected` sem lançar) —
   * é um bug real, uma invariante violada, algo genuinamente inesperado.
   * Antes desta captura, esse erro simplesmente propagava: a transação SQL
   * inteira dava ROLLBACK (nada persistia) e o chamador via um 500 genérico
   * (HTTP) ou um retry silencioso sem fim (SQS/worker) — sem nenhum registro
   * de que aquela tentativa específica falhou. Capturar AQUI, ainda DENTRO
   * da mesma transação (que não deu rollback ainda, porque a exceção não
   * saiu do callback de `em.transactional()`), permite gravar a transação
   * como `FAILED` atomicamente, com o mesmo `trxEm` — o mesmo padrão de
   * `persistRejected()`, só que para o caso "não é regra de negócio".
   *
   * "Best effort", não uma garantia universal: se o PRÓPRIO erro for de
   * conectividade com o banco (não algo que dá pra gravar), a chamada a
   * `persistFailed()` abaixo também vai falhar, e aí sim propaga de
   * verdade — não existe como registrar uma falha usando a mesma
   * infraestrutura que acabou de falhar.
   */
  private async resolveAndApply(
    trxEm: EntityManager,
    wallet: Wallet,
    transaction: WagerTransaction,
    eventContext: EventContext,
  ): Promise<ProcessWagerTransactionResult> {
    try {
      return await this.attemptResolveAndApply(trxEm, wallet, transaction, eventContext);
    } catch (error) {
      return this.persistFailed(trxEm, transaction, error, eventContext);
    }
  }

  private async attemptResolveAndApply(
    trxEm: EntityManager,
    wallet: Wallet,
    transaction: WagerTransaction,
    eventContext: EventContext,
  ): Promise<ProcessWagerTransactionResult> {
    // Definida somente quando a transação é REFUND/ROLLBACK e a referência
    // foi encontrada e validada — permanece `undefined` para BET/WIN/LOSS
    // (que não têm referência) e é lida via `reference?.id` mais abaixo.
    let reference: WagerTransaction | undefined;

    if (transaction.requiresReference()) {
      // `create()` já garantiu que referenceExternalTransactionId existe
      // para REFUND/ROLLBACK — o `!` reflete essa invariante, não uma aposta.
      reference =
        (await this.wagerTransactionRepository.findByProviderAndExternalId(
          trxEm,
          transaction.providerId,
          transaction.referenceExternalTransactionId!,
        )) ?? undefined;

      if (!reference) {
        return this.persistPendingReference(trxEm, transaction, eventContext);
      }

      const referenceFailure = await this.validateReference(trxEm, transaction, reference);
      if (referenceFailure) {
        return this.persistRejected(trxEm, transaction, referenceFailure, eventContext);
      }
    }

    if (!transaction.affectsBalance()) {
      // LOSS: só registra o resultado, nunca mexe em saldo nem gera ledger.
      transaction.markProcessed(reference?.id);
      await this.wagerTransactionRepository.save(trxEm, transaction);
      await this.outboxRepository.insert(
        trxEm,
        OutboxMessage.enqueue(WagerTransactionProcessed.from(transaction, eventContext)),
      );
      return { outcome: 'processed', transaction };
    }

    let ledgerEntry;
    try {
      const direction = transaction.ledgerDirectionFor(reference);
      ledgerEntry =
        direction === LedgerDirection.Debit
          ? wallet.debit(transaction.money, transaction.id)
          : wallet.credit(transaction.money, transaction.id);
    } catch (error) {
      const failureCode = this.translateBalanceError(error, transaction.kind);
      if (failureCode === null) {
        throw error;
      }
      return this.persistRejected(trxEm, transaction, failureCode, eventContext);
    }

    transaction.markProcessed(reference?.id);

    // Lição registrada no CLAUDE.md (6.1): sem `@ManyToOne` entre agregados
    // (decisão 1.6 — referências são por ID puro), o MikroORM não tem como
    // inferir que `WalletLedgerEntry.transactionId` aponta para esta
    // WagerTransaction. Quando `transaction` é nova (fluxo de `execute()`),
    // as duas são linhas NOVAS no mesmo flush, e sem grafo de relação a
    // ordem de INSERT não é garantida — isso já quebrou de verdade uma vez
    // neste projeto. Flush explícito e separado da transação ANTES do
    // lançamento de ledger evita a violação de FK; no fluxo de retry
    // (`transaction` já existe, é um UPDATE) este flush extra é inofensivo,
    // só not-strictly-necessary — manter o mesmo caminho para os dois
    // chamadores evita duas versões do método para manter sincronizadas.
    await this.wagerTransactionRepository.save(trxEm, transaction);
    await trxEm.flush();

    // Wallet é um UPDATE (linha já existente, travada por findByIdForUpdate)
    // — a lição 6.1 não se aplica a ela. WalletLedgerEntry e os 2 outbox
    // podem ir no mesmo flush final (implícito, ao fim do callback de
    // `transactional()`): outbox não declara FK para nada (seção 5, passo 6).
    await this.walletRepository.save(trxEm, wallet);
    await this.ledgerRepository.insert(trxEm, ledgerEntry);
    await this.outboxRepository.insert(
      trxEm,
      OutboxMessage.enqueue(WagerTransactionProcessed.from(transaction, eventContext)),
    );
    await this.outboxRepository.insert(
      trxEm,
      OutboxMessage.enqueue(WalletBalanceChanged.from(wallet, ledgerEntry, eventContext)),
    );

    return { outcome: 'processed', transaction };
  }

  private async persistPendingReference(
    trxEm: EntityManager,
    transaction: WagerTransaction,
    eventContext: EventContext,
  ): Promise<ProcessWagerTransactionResult> {
    transaction.markPendingReference();
    await this.wagerTransactionRepository.save(trxEm, transaction);
    await this.outboxRepository.insert(
      trxEm,
      OutboxMessage.enqueue(WagerTransactionPendingReference.from(transaction, eventContext)),
    );
    return { outcome: 'pendingReference', transaction };
  }

  private async persistRejected(
    trxEm: EntityManager,
    transaction: WagerTransaction,
    failureCode: FailureCode,
    eventContext: EventContext,
  ): Promise<ProcessWagerTransactionResult> {
    transaction.reject(failureCode);
    await this.wagerTransactionRepository.save(trxEm, transaction);
    await this.outboxRepository.insert(
      trxEm,
      OutboxMessage.enqueue(WagerTransactionRejected.from(transaction, eventContext)),
    );
    return { outcome: 'rejected', transaction, failureCode };
  }

  /**
   * Chamado de `resolveAndApply()` quando algo inesperado escapa de
   * `attemptResolveAndApply()` — nunca diretamente pelo fluxo normal. Ver o
   * comentário completo em `resolveAndApply()` sobre por que isso é seguro
   * (ainda dentro da mesma transação SQL) e por que é "best effort" (se o
   * próprio erro for de conectividade, este `save`/`insert` também falha, e
   * a exceção original propaga de verdade — não tem como evitar isso).
   */
  private async persistFailed(
    trxEm: EntityManager,
    transaction: WagerTransaction,
    error: unknown,
    eventContext: EventContext,
  ): Promise<ProcessWagerTransactionResult> {
    if (transaction.isTerminal()) {
      // O erro aconteceu DEPOIS de `markProcessed()`/`reject()` já terem
      // rodado (ex.: falha ao inserir na outbox, já com o agregado em
      // memória marcado PROCESSED/REJECTED) — `fail()` lançaria
      // `InvalidTransactionStateError` (transição inválida a partir de um
      // estado terminal). Não existe como registrar "FAILED" sem violar
      // essa invariante; repropaga o erro ORIGINAL (rollback normal, o
      // mesmo comportamento de antes desta função existir) em vez de
      // mascará-lo com um erro de transição de estado que não é a causa
      // raiz de nada.
      throw error;
    }

    const failureCode = FailureCode.InfrastructurePermanentFailure;
    transaction.fail(failureCode);
    await this.wagerTransactionRepository.save(trxEm, transaction);
    await this.outboxRepository.insert(
      trxEm,
      OutboxMessage.enqueue(WagerTransactionFailed.from(transaction, eventContext)),
    );
    // O stack trace vai pro log (detalhe de depuração real), nunca pro
    // evento de integração nem pra resposta ao chamador (seção 12: sem
    // vazar detalhe interno) — o evento e o `failureCode` já dizem o
    // suficiente pra quem consome de fora.
    this.logger.error(
      { transactionId: transaction.id, walletId: transaction.walletId },
      `Unexpected error while processing wager transaction — marked as FAILED: ${
        error instanceof Error ? error.stack : String(error)
      }`,
    );
    return { outcome: 'failed', transaction, failureCode };
  }

  /**
   * Traduz os dois erros de negócio que `Wallet.debit()/credit()` podem
   * lançar para o FailureCode correto — só o use case sabe se está
   * processando um BET (saldo insuficiente = jogador sem fundos) ou uma
   * reversão (saldo insuficiente = saldo já mudou desde a operação original,
   * regra 9 da seção 7 — código distinto de propósito). `null` sinaliza "não
   * é um dos dois esperados, relance o erro original" (ex.: um bug real).
   */
  private translateBalanceError(error: unknown, kind: WagerTransactionKind): FailureCode | null {
    if (error instanceof InsufficientBalanceError) {
      return kind === WagerTransactionKind.Bet
        ? FailureCode.InsufficientBalance
        : FailureCode.ReversalWouldCauseNegativeBalance;
    }
    if (error instanceof WalletCurrencyMismatchError) {
      return FailureCode.CurrencyMismatch;
    }
    return null;
  }

  /**
   * Regras 2 a 5 da seção 7 do desafio, nesta ordem: contexto, kind
   * permitido, referência revertível, ainda não revertida, valor igual.
   */
  private async validateReference(
    trxEm: EntityManager,
    transaction: WagerTransaction,
    reference: WagerTransaction,
  ): Promise<FailureCode | null> {
    // Regra 2: mesmo player, wallet e rodada — providerId já é garantido pela
    // própria query (findByProviderAndExternalId busca por providerId igual).
    // Moeda não é checada à parte: walletId igual já garante moeda igual,
    // porque uma Wallet tem exatamente uma moeda fixa (migration 0001,
    // UNIQUE playerId+currency) — checar moeda de novo validaria algo que
    // não pode divergir dado que a wallet já bateu.
    if (
      reference.walletId !== transaction.walletId ||
      reference.playerId !== transaction.playerId ||
      reference.roundId !== transaction.roundId
    ) {
      return FailureCode.ReferenceContextMismatch;
    }

    // Regra 3: REFUND só reverte BET; ROLLBACK reverte BET, WIN ou REFUND.
    const allowedReferenceKinds: ReadonlySet<WagerTransactionKind> =
      transaction.kind === WagerTransactionKind.Refund
        ? new Set([WagerTransactionKind.Bet])
        : new Set([WagerTransactionKind.Bet, WagerTransactionKind.Win, WagerTransactionKind.Refund]);
    if (!allowedReferenceKinds.has(reference.kind)) {
      return FailureCode.ReferenceKindNotAllowed;
    }

    if (reference.status !== WagerTransactionStatus.Processed) {
      return FailureCode.ReferenceNotReversible;
    }

    // Regra 4: uma referência só pode ser revertida uma vez POR TIPO de
    // operação. Checado dentro da mesma transação que já travou a wallet —
    // sem lock próprio (comentário do port): a referência pertence à mesma
    // wallet já travada, então já está serializada.
    const alreadyReversed = await this.wagerTransactionRepository.findAppliedReversal(
      trxEm,
      reference.id,
      transaction.kind,
    );
    if (alreadyReversed) {
      return FailureCode.ReferenceAlreadyReversed;
    }

    // Regra 5: sem reversão parcial — o valor tem que ser exatamente igual.
    if (!reference.money.equals(transaction.money)) {
      return FailureCode.ReferenceAmountMismatch;
    }

    return null;
  }
}
