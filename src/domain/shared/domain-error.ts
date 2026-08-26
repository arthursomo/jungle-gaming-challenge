/**
 * Base para todos os erros de domínio.
 *
 * Por que uma classe abstrata com `code` obrigatório, em vez de usar `Error` puro
 * ou strings soltas espalhadas pelo código: o provedor que consome a API precisa
 * de um identificador estável e legível por máquina para decidir se reenvia,
 * corrige o payload ou desiste (seção 7.2 do desafio). Se o "código do erro" fosse
 * só `error.message`, qualquer refatoração de texto quebraria silenciosamente o
 * contrato com quem chama a API. Com `code` como propriedade tipada, o compilador
 * força cada subclasse a declarar o seu, e o mapeamento HTTP (na camada de
 * interface) fica uma função pura de `code -> status`, sem parsing de string.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    // Mantém o stack trace apontando para o call site real (V8/Bun), não para
    // este construtor — sem isso, todo erro de domínio "nasceria" aqui dentro.
    Error.captureStackTrace?.(this, new.target);
  }
}

/**
 * Erro de validação de entrada (payload malformado, valor fora do domínio válido).
 * Mapeia para 400 na borda HTTP — é responsabilidade de quem chamou corrigir o payload,
 * não algo que um retry resolve sozinho.
 */
export abstract class DomainValidationError extends DomainError {}

/**
 * Violação de invariante de negócio (ex.: saldo insuficiente, referência já revertida).
 * Mapeia para uma rejeição de negócio (ver seção 7.2) — o payload estava bem formado,
 * mas a operação não pode ser aplicada dado o estado atual do sistema.
 */
export abstract class BusinessRuleViolationError extends DomainError {}

/**
 * Erro de programação: alguém tentou uma transição de estado inválida em um
 * agregado (ex.: transicionar uma WagerTransaction que já é terminal). Isso NUNCA
 * deveria acontecer em produção se o use case está correto — não é uma rejeição
 * de negócio, é um bug. Fica separado dos dois acima de propósito: se isso for
 * capturado em produção, o tratamento correto é logar como erro grave e investigar,
 * não devolver uma resposta "normal" de rejeição pro provedor.
 */
export abstract class InvariantViolationError extends DomainError {}
