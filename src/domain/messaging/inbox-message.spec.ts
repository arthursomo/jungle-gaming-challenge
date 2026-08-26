import { describe, expect, it } from 'bun:test';
import { InboxMessage } from './inbox-message';
import { InboxMessageAlreadyProcessedError } from './messaging.errors';

describe('InboxMessage', () => {
  it('nasce não processada', () => {
    const msg = InboxMessage.receive({
      messageId: 'msg-123',
      consumerName: 'wager-transactions-consumer',
      payloadHash: 'hash-abc',
    });
    expect(msg.isProcessed()).toBe(false);
    expect(msg.processedAt).toBeUndefined();
  });

  it('markProcessed() marca como processada', () => {
    const msg = InboxMessage.receive({
      messageId: 'msg-123',
      consumerName: 'wager-transactions-consumer',
      payloadHash: 'hash-abc',
    });
    const at = new Date('2026-01-01T00:00:00.000Z');
    msg.markProcessed(at);
    expect(msg.isProcessed()).toBe(true);
    expect(msg.processedAt).toEqual(at);
  });

  it('markProcessed() chamado duas vezes lança erro — dedup deve impedir isso antes', () => {
    const msg = InboxMessage.receive({
      messageId: 'msg-123',
      consumerName: 'wager-transactions-consumer',
      payloadHash: 'hash-abc',
    });
    msg.markProcessed();
    expect(() => msg.markProcessed()).toThrow(InboxMessageAlreadyProcessedError);
  });

  it('rehydrate() reconstrói o estado persistido', () => {
    const receivedAt = new Date('2026-01-01T00:00:00.000Z');
    const processedAt = new Date('2026-01-01T00:00:05.000Z');
    const msg = InboxMessage.rehydrate({
      messageId: 'msg-123',
      consumerName: 'wager-transactions-consumer',
      payloadHash: 'hash-abc',
      receivedAt,
      processedAt,
    });
    expect(msg.isProcessed()).toBe(true);
    expect(msg.processedAt).toEqual(processedAt);
  });
});
