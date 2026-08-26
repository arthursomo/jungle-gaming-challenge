import { describe, expect, it } from 'bun:test';
import { WagerTransaction, WagerTransactionKind } from '../wager-transaction/wager-transaction';
import { Money } from '../money/money';
import { WagerTransactionProcessed } from './events';
import { OutboxMessage, computeBackoffDelayMs } from './outbox-message';
import { OutboxMessageAlreadyPublishedError } from './messaging.errors';

function processedTransaction() {
  const tx = WagerTransaction.create({
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: 'hash-abc',
    walletId: 'wallet-1',
    playerId: 'player-1',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: WagerTransactionKind.Bet,
    money: Money.from({ amount: '25.00', currency: 'BRL' }),
  });
  tx.markProcessed(undefined, new Date('2026-01-01T00:00:00.000Z'));
  return tx;
}

describe('OutboxMessage', () => {
  describe('enqueue()', () => {
    it('nasce pendente, com 0 tentativas e o payload do envelope completo', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);

      expect(outboxMessage.isPending()).toBe(true);
      expect(outboxMessage.attempts).toBe(0);
      expect(outboxMessage.eventType).toBe('WagerTransactionProcessed');
      expect(outboxMessage.payload['eventId']).toBe(event.eventId);
      expect(outboxMessage.payload['data']).toEqual(event.toJSON().data as unknown as Record<string, unknown>);
    });
  });

  describe('isDue()', () => {
    it('mensagem recém-criada está due imediatamente', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);
      expect(outboxMessage.isDue(new Date())).toBe(true);
    });

    it('mensagem publicada nunca está due', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);
      outboxMessage.markPublished();
      expect(outboxMessage.isDue(new Date())).toBe(false);
    });

    it('mensagem com retry agendado no futuro não está due ainda', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);
      const now = new Date('2026-01-01T00:00:00.000Z');
      outboxMessage.scheduleRetry(now);

      expect(outboxMessage.isDue(now)).toBe(false);
      // Mas fica due assim que o horário do backoff é alcançado.
      const afterBackoff = new Date(now.getTime() + computeBackoffDelayMs(1) + 1);
      expect(outboxMessage.isDue(afterBackoff)).toBe(true);
    });
  });

  describe('scheduleRetry()', () => {
    it('incrementa attempts e aplica backoff exponencial crescente', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);
      const now = new Date('2026-01-01T00:00:00.000Z');

      outboxMessage.scheduleRetry(now);
      const firstDelay = outboxMessage.nextAttemptAt!.getTime() - now.getTime();

      outboxMessage.scheduleRetry(now);
      const secondDelay = outboxMessage.nextAttemptAt!.getTime() - now.getTime();

      expect(outboxMessage.attempts).toBe(2);
      expect(secondDelay).toBeGreaterThan(firstDelay);
    });

    it('não pode ser chamado numa mensagem já publicada', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);
      outboxMessage.markPublished();
      expect(() => outboxMessage.scheduleRetry()).toThrow(OutboxMessageAlreadyPublishedError);
    });
  });

  describe('markPublished()', () => {
    it('marca como publicada e limpa o agendamento de retry', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);
      outboxMessage.scheduleRetry();
      outboxMessage.markPublished();

      expect(outboxMessage.isPending()).toBe(false);
      expect(outboxMessage.nextAttemptAt).toBeUndefined();
    });

    it('não pode ser chamado duas vezes — dois publishers pegando a mesma linha em memória seria bug de orquestração', () => {
      const event = WagerTransactionProcessed.from(processedTransaction(), {
        correlationId: 'corr-1',
      });
      const outboxMessage = OutboxMessage.enqueue(event);
      outboxMessage.markPublished();
      expect(() => outboxMessage.markPublished()).toThrow(OutboxMessageAlreadyPublishedError);
    });
  });
});
