# Revisão de qualidade — achados corrigidos por solicitação do usuário

Este arquivo documenta especificamente os problemas encontrados na revisão
pedida após a construção inicial da camada de infraestrutura ("reveja o que
foi feito... código limpo e sem excessos desnecessários"). Não é o changelog
do projeto inteiro — é o registro do que essa revisão pontual pegou, para
deixar claro o que foi resolvido por causa dela.

Nenhum destes era um bug funcional (a suíte de testes e o `tsc --noEmit` já
passavam antes da revisão). São problemas de precisão, honestidade do
comentário com o código, e código morto — exatamente o tipo de coisa que
sobrevive a testes automatizados mas degrada a manutenibilidade e a confiança
de quem lê o código depois.

---

## 1. Comentário descrevia uma implementação que não é a real

**Arquivo:** `src/infrastructure/persistence/repositories/wallet.repository.ts`

O comentário do método `save()` dizia que a linha gerenciada era reaproveitada
"via `getReference()`". O código de verdade usa `em.getUnitOfWork().getById()`
— um método diferente, que sobrou de um rascunho anterior nunca atualizado
depois que a implementação mudou.

**Risco se não corrigido:** alguém lendo o comentário para entender o
mecanismo real seria levado a procurar (ou usar) um método que não é o que
está de fato em uso.

---

## 2. Comentário citava uma função que nunca existiu

**Arquivo:** `src/domain/money/money.ts`

O comentário sobre a configuração de `rounding: ROUND_DOWN` dizia "ver
`ensureScale`" — uma função que não existe, e nunca existiu, em nenhum ponto
do histórico deste arquivo.

**Risco se não corrigido:** busca perdida por código inexistente durante
manutenção futura.

---

## 3. Referência de migration incompleta

**Arquivo:** `src/infrastructure/persistence/mappers/mapper.errors.ts`

O comentário de `UnknownPersistedEnumValueError` citava só a "migration
0002" como origem das CHECK constraints relevantes. Na prática, essa mesma
classe de erro também é usada por `WalletLedgerEntryMapper` para validar o
campo `direction`, cuja constraint vive na migration 0003 — não coberta pela
citação original.

**Risco se não corrigido:** referência tecnicamente incompleta que poderia
confundir uma investigação de bug futura sobre um dos dois pontos de uso.

---

## 4. Comentários afirmavam como fato coisas que ainda não existem

**Arquivos:** `src/domain/wallet/wallet.ts`, `src/domain/wager-transaction/payload-hash.ts`,
`src/domain/messaging/outbox-message.ts`, `src/infrastructure/persistence/repositories/wallet.repository.ts`

Quatro comentários descreviam, com tom afirmativo, coisas que fazem parte do
plano mas ainda não foram construídas: um `src/main.ts` com middleware de
`RequestContext` (o bootstrap da aplicação NestJS ainda não existe), um
`ARCHITECTURE.md` documentando trade-offs (também ainda não escrito), e "o
call site real no use case" para um use case que, no momento em que o
comentário foi escrito, ainda não existia.

**Risco se não corrigido:** um leitor (ou uma versão futura de mim mesmo)
poderia acreditar que esses artefatos já existem e procurá-los, ou pior,
assumir que uma garantia de design (como o middleware de `RequestContext`)
já está em vigor quando na verdade ainda é só intenção documentada.

**Correção:** reescritos para deixar explícito o tempo verbal correto —
"quando o bootstrap for escrito", "o call site esperado é", etc.

---

## 5. Código morto — `Money.toPersistenceDecimal()`

**Arquivo:** `src/domain/money/money.ts`

Método público que nunca era chamado por nenhum mapper, nenhum teste, em
lugar nenhum do código. Todos os mappers de persistência já usam
`.toJSON().amount` (string) para gravar o valor monetário — que é, inclusive,
o design correto documentado na própria `WalletOrmEntity` (evitar
`number` para não introduzir erro de ponto flutuante). O método era
especulativo, adicionado "por via das dúvidas", e nunca teve utilidade real.

**Correção:** removido.

---

## 6. Código morto com cast inseguro — `OutboxMessage.toSerializedEvent<T>()`

**Arquivo:** `src/domain/messaging/outbox-message.ts`

Método que nunca era chamado em lugar nenhum (nem pelos testes), e que fazia
um cast duplo (`as unknown as SerializedIntegrationEvent<T>`) sem validar
nada em runtime — dava falsa sensação de segurança de tipo sobre um dado que
já estava acessível, sem cast nenhum, via `message.payload` (propriedade
pública já existente).

**Correção:** removido. Um futuro worker de outbox pode ler `message.payload`
diretamente.

---

## 7. Mistura de idioma

**Arquivo:** `src/application/ports/wallet-repository.port.ts`

A palavra inglesa "Given" solta no meio de uma frase em português ("Given o
timebox de 3 dias...").

**Correção:** trocado por "Dado".

---

## Verificação após as correções

Todas as correções acima foram seguidas de:
- `tsc --noEmit` limpo (modo estrito completo, sem exceções)
- Suíte de domínio: 79/79 testes passando
- Suíte de integração (contra Postgres real): 4/4 testes passando, rodados
  duas vezes seguidas para confirmar ausência de flakiness

Nenhuma correção desta lista alterou comportamento — são todas mudanças de
precisão de comentário ou remoção de código sem uso, por isso a suíte de
testes permaneceu 100% verde do início ao fim.
