import { describe, expect, it } from 'bun:test';
import { computeCanonicalPayloadHash } from './payload-hash';

describe('computeCanonicalPayloadHash', () => {
  const basePayload = {
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    playerId: 'player-1',
    walletId: 'wallet-1',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
  };

  it('é determinístico para o mesmo payload', () => {
    expect(computeCanonicalPayloadHash(basePayload)).toBe(
      computeCanonicalPayloadHash(basePayload),
    );
  });

  it('ignora a ordem das chaves do objeto de entrada', () => {
    const reordered = {
      kind: 'BET',
      money: { currency: 'BRL', amount: '25.00' },
      gameId: 'fortune-chimp',
      roundId: 'round-987',
      walletId: 'wallet-1',
      playerId: 'player-1',
      externalTransactionId: 'transaction-123',
      providerId: 'provider-a',
    };

    expect(computeCanonicalPayloadHash(reordered)).toBe(
      computeCanonicalPayloadHash(basePayload),
    );
  });

  it('muda o hash quando um campo de negócio diverge (payload conflitante)', () => {
    const divergentAmount = { ...basePayload, money: { amount: '30.00', currency: 'BRL' } };
    expect(computeCanonicalPayloadHash(divergentAmount)).not.toBe(
      computeCanonicalPayloadHash(basePayload),
    );
  });

  it('trata referenceExternalTransactionId ausente de forma consistente', () => {
    const withoutRef = { ...basePayload };
    const withUndefinedRef = { ...basePayload, referenceExternalTransactionId: undefined };
    expect(computeCanonicalPayloadHash(withoutRef)).toBe(
      computeCanonicalPayloadHash(withUndefinedRef),
    );
  });

  it('muda o hash quando referenceExternalTransactionId está presente vs ausente', () => {
    const withRef = { ...basePayload, referenceExternalTransactionId: 'bet-1' };
    expect(computeCanonicalPayloadHash(withRef)).not.toBe(
      computeCanonicalPayloadHash(basePayload),
    );
  });
});
