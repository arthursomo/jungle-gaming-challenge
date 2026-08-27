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

---

# Segunda rodada — revisão pedida com o projeto já completo (100/100 + diferenciais)

Pedido explícito do usuário depois de fechar todo o escopo obrigatório e os
dois diferenciais opcionais (teste de carga; partidas dobradas descartado de
propósito): "Você fez uma checagem em todos os arquivos para ver se não
tinha código morto ou comentário sem sentido?" — resposta honesta: não,
ainda não tinha sido feita como passada dedicada (só correções pontuais
quando eu esbarrava em algo ao editar). Esta seção é essa passada,
feita agora.

Metodologia: (1) grep por TODO/FIXME/HACK e código comentado — nada
encontrado; (2) checagem de todo `export` de nível superior em `src/`
contra seus usos no resto do repositório, pra achar tipo/classe/função
exportada e nunca importada em lugar nenhum; (3) checagem de todo método
público de cada classe de domínio contra seus usos fora do próprio arquivo
(e fora do próprio spec), pra achar método nunca chamado por nenhum
use case/worker/consumer/controller real.

## 8. Classe de erro morta com comentário que afirma ser o mecanismo real

**Arquivo:** `src/domain/wallet/wallet.errors.ts`

`ReversalWouldCauseNegativeBalanceError` existia, com um comentário
explicando que era "deliberadamente um código DIFERENTE de
InsufficientBalanceError" para distinguir saldo insuficiente numa aposta de
saldo insuficiente numa reversão — mas a classe nunca era lançada em lugar
nenhum. O mecanismo REAL (confirmado lendo `wallet.ts`) é `Wallet.debit()`/
`credit()` lançarem sempre o mesmo `InsufficientBalanceError` genérico, e
`ProcessWagerTransactionUseCase.translateBalanceError()` traduzir para o
`FailureCode` certo por contexto (`INSUFFICIENT_BALANCE` vs
`REVERSAL_WOULD_CAUSE_NEGATIVE_BALANCE`) — os dois FailureCodes existem e
são usados de verdade; só a classe de erro dedicada nunca foi.

**Risco se não corrigido:** alguém lendo o comentário concluiria que existe
uma distinção de TIPO de erro no domínio quando na verdade a distinção
acontece inteiramente no use case, sobre o mesmo erro.

**Correção:** classe removida.

## 9. `Money.negate()` — método morto com a MESMA alegação falsa em 3 lugares

**Arquivos:** `src/domain/money/money.ts`, `src/domain/wallet/wallet.errors.ts`,
`src/domain/money/money.errors.ts`

`negate()` tinha o comentário "Base para ROLLBACK: 'aplicar o oposto do que
a referência fez'" — e a mesma alegação se repetia, com palavras diferentes,
em DOIS outros arquivos (`wallet.errors.ts`: "As regras de sinal (negate()
para ROLLBACK, etc.) são resolvidas... na camada de aplicação"; e
`money.errors.ts`, sobre por que resultados aritméticos internos podem ser
negativos: "isso é legítimo e é o próprio motivo de negate() existir").
Nenhuma delas é verdade: `WagerTransaction.ledgerDirectionFor()` resolve a
direção de um ROLLBACK invertendo o ENUM `LedgerDirection` (Debit↔Credit) —
nunca invertendo o sinal de um `Money`. `negate()` não tinha nenhuma chamada
em `src/application`, `src/infrastructure` ou `src/interfaces`; só existia
no próprio teste unitário do método.

**Risco se não corrigido:** três pontos de documentação diferentes
reforçando um mecanismo que não existe — o tipo de erro que sobrevive
porque cada leitura isolada "parece" confirmar as outras.

**Correção:** método e seu teste dedicado removidos; os dois comentários em
`wallet.errors.ts`/`money.errors.ts` reescritos para descrever o mecanismo
real (inversão de enum) e o caso genuíno de resultado interno negativo
(`ReconcileWalletUseCase` calculando uma diferença que pode ser negativa).

## 10. Dois comentários "ainda não existe" sobre coisas que já existem há muito tempo

**Arquivos:** `src/infrastructure/persistence/repositories/wallet.repository.ts`,
`src/application/use-cases/process-wager-transaction.use-case.ts`

Os dois diziam, ao pé da letra, que "`src/main.ts` ainda não existe" — verdade
quando escritos (bem no início do projeto), falso agora: `main.ts` existe,
registra o middleware `RequestContext` via `PersistenceModule`, e
`ARCHITECTURE.md` (que um dos dois comentários também dizia "ainda não
escrito") também já existe. Mesma categoria do achado 4 da primeira rodada
deste arquivo — o tipo de comentário que não foi atualizado quando a
realidade que ele descrevia mudou.

**Correção:** reescritos para descrever o design real e atual — por que
`{ clear: true }` continua necessário mesmo com o middleware existindo (o
use case também é chamado pelo consumer SQS e pelo worker de
PENDING_REFERENCE, nenhum dos quais passa pelo middleware HTTP).

## 11. Achado reportado e depois resolvido: um caminho de falha modelado mas nunca usado

**Arquivos:** `src/domain/wager-transaction/wager-transaction.ts` (`fail()`),
`src/domain/wager-transaction/failure-code.ts` (`InfrastructurePermanentFailure`),
`src/application/use-cases/process-wager-transaction.use-case.ts`,
`src/domain/messaging/events.ts` (`WagerTransactionFailed`, novo),
`src/interfaces/http/wagering/wagering.controller.ts`,
`src/infrastructure/workers/pending-reference-reprocessor.worker.ts`

Diferente dos achados acima, não era um comentário errado — era uma
funcionalidade real, modelada e testada no domínio (`fail()` move a
transação para o status terminal `FAILED`, distinto de `REJECTED`;
`FailureCode.InfrastructurePermanentFailure` existe especificamente para
isso), mas nunca invocada por nenhum use case, worker ou consumer real. Um
erro de infraestrutura genuíno durante o processamento de uma
`WagerTransaction` simplesmente propagava como exceção não tratada, sem
deixar nenhum registro.

Reportado ao usuário em vez de decidido sozinho (era uma escolha de design,
não uma limpeza) — a decisão foi **plugar o caminho**, não remover a
modelagem. Implementação: `resolveAndApply()` virou um wrapper fino que
captura qualquer erro que escape de `attemptResolveAndApply()` (a lógica de
negócio real, renomeada) e chama `persistFailed()` — que grava a transação
como `FAILED` na MESMA transação SQL ainda aberta (não precisa reabrir
nada), publica um novo evento `WagerTransactionFailed`, e devolve um novo
outcome `'failed'` do `ProcessWagerTransactionResult`.

**Caso extremo encontrado e protegido durante a implementação**: se o erro
acontecer DEPOIS de `markProcessed()`/`reject()` já terem rodado (ex.: falha
ao inserir na outbox), o agregado em memória já reivindicou um status
terminal — chamar `fail()` lançaria `InvalidTransactionStateError` (transição
inválida a partir de estado terminal) em vez de gravar graciosamente.
`persistFailed()` checa `transaction.isTerminal()` primeiro (método que,
aliás, não tinha nenhum uso real até este ponto) e, se já terminal, deixa o
erro ORIGINAL propagar em vez de mascará-lo com um erro de transição que não
é a causa raiz — mesmo comportamento de "best effort" documentado no
próprio código: se o erro em si for de conectividade com o banco, a
tentativa de gravar `FAILED` também falha, e não tem como evitar isso.

Testado com 2 testes de integração novos contra Postgres real (não mocks de
verdade — monkey-patch de um método público, mesmo padrão já usado em
`worker-killed-before-ack.spec.ts`): (1) erro antes de `markProcessed()` →
`FAILED` persistido, saldo intocado, evento `WagerTransactionFailed`
publicado; (2) erro DEPOIS de `markProcessed()` → erro original propaga sem
mascaramento, rollback completo (nem a WagerTransaction persiste).

## Verificação após a segunda rodada

- `tsc --noEmit` limpo (modo estrito completo)
- Suíte de domínio: 79/79 testes passando (80 → 79: o teste dedicado de
  `negate()` foi removido junto com o método)
- Integração + concorrência (contra Postgres/LocalStack reais, Docker
  subido pelo usuário): **141/142 passando**, rodado 2x seguidas para
  confirmar ausência de flakiness. O único "fail" é
  `three-real-instances.smoke.spec.ts`, que por design falha rápido com uma
  mensagem explicando o motivo quando os 3 containers `app`/`app-2`/`app-3`
  não estão no ar (não fazem parte deste ciclo de verificação) — não é uma
  regressão. Nenhuma quebra causada pelas remoções de código morto ou pelos
  comentários reescritos.

Rodada considerada fechada.
