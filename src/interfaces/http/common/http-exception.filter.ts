import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import {
  BusinessRuleViolationError,
  DomainError,
  DomainValidationError,
} from '../../../domain/shared/domain-error';

/**
 * Envelope de erro único para a API inteira — seção 9 do desafio exige
 * distinguir claramente as categorias de erro "de forma consistente entre
 * todos os endpoints". `failureCode` é sempre estável e legível por
 * máquina: o `.code` da classe de erro quando é um `DomainError`, ou um
 * código sintético (`VALIDATION_ERROR`, `INTERNAL_ERROR`) para o resto.
 */
interface HttpErrorBody {
  failureCode: string;
  message: string;
}

/** Ver o comentário equivalente em `wallets.controller.ts` — evita depender de `@types/express` só por causa disto. */
interface MinimalHttpResponse {
  status(code: number): { json(body: unknown): void };
}

/**
 * `@Catch()` sem argumento = pega TUDO, não só `DomainError` — é o que
 * permite normalizar também os erros que o Nest já lança sozinho antes de
 * qualquer controller rodar (`ValidationPipe` do class-validator, por
 * exemplo, que por padrão devolve `{message, error, statusCode}`, um
 * formato diferente do resto da API). Sem isso, o mesmo código HTTP 400
 * viria com corpos de formato diferente dependendo da causa — exatamente o
 * que a seção 9 pede para evitar.
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  catch(error: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<MinimalHttpResponse>();
    const { status, body } = this.resolve(error);
    response.status(status).json(body);
  }

  private resolve(error: unknown): { status: number; body: unknown } {
    if (error instanceof DomainError) {
      return { status: this.resolveDomainErrorStatus(error), body: { failureCode: error.code, message: error.message } };
    }

    if (error instanceof HttpException) {
      const status = error.getStatus();
      const payload = error.getResponse();

      // `HealthCheckService.check()` (Terminus) lança `ServiceUnavailableException`
      // com o próprio `HealthCheckResult` ({status, info, error, details}) como
      // corpo — um formato estruturado por indicador (qual falhou: database,
      // sqs, ...), útil pra quem monitora `/health/ready`. Reembrulhar isso no
      // envelope `{failureCode, message}` do resto da API jogaria fora esse
      // detalhe; descoberto derrubando o LocalStack de propósito e vendo a
      // resposta virar um genérico "HTTP_503" sem dizer qual indicador falhou.
      if (this.isHealthCheckResult(payload)) {
        return { status, body: payload };
      }

      // Um controller que já lançou `new ConflictException({ failureCode, message })`
      // (ver wallets.controller.ts) já está no formato certo — não reembrulha.
      if (this.isAlreadyNormalized(payload)) {
        return { status, body: payload };
      }

      // Formato padrão do Nest para o resto (inclui o array de mensagens do
      // ValidationPipe, e o 404 automático de rota não mapeada) —
      // normalizado para o mesmo envelope, com um failureCode derivado do
      // texto de status HTTP do próprio Nest ("Not Found" -> "NOT_FOUND"),
      // não um código genérico único que colapsaria 400 de payload
      // malformado com 404 de rota inexistente.
      const message = this.extractMessage(payload, error.message);
      return { status, body: { failureCode: this.extractFailureCode(payload, status), message } };
    }

    // Qualquer coisa não prevista (bug real, falha de infraestrutura não
    // traduzida) — nunca vaza detalhes internos na resposta; loga em
    // detalhe e devolve uma mensagem genérica.
    this.logger.error(
      'Unhandled exception reached the HTTP boundary',
      error instanceof Error ? error.stack : String(error),
    );
    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: { failureCode: 'INTERNAL_ERROR', message: 'Internal server error' },
    };
  }

  /**
   * As 3 categorias de `DomainError` (seção 4 do CLAUDE.md) já carregam a
   * semântica HTTP pretendida no próprio nome: `DomainValidationError` → 400
   * (payload malformado, corrigível pelo chamador); `BusinessRuleViolationError`
   * → 422 (payload bem formado, mas a operação não pode ser aplicada dado o
   * estado atual — o `failureCode` específico, ex. `WALLET.INSUFFICIENT_BALANCE`,
   * carrega o motivo); `InvariantViolationError` → 500 (bug de programação,
   * nunca deveria acontecer em produção).
   */
  private resolveDomainErrorStatus(error: DomainError): number {
    if (error instanceof DomainValidationError) {
      return HttpStatus.BAD_REQUEST;
    }
    if (error instanceof BusinessRuleViolationError) {
      return HttpStatus.UNPROCESSABLE_ENTITY;
    }
    return HttpStatus.INTERNAL_SERVER_ERROR;
  }

  private isHealthCheckResult(payload: unknown): boolean {
    if (typeof payload !== 'object' || payload === null) {
      return false;
    }
    const record = payload as Record<string, unknown>;
    return 'status' in record && 'info' in record && 'error' in record && 'details' in record;
  }

  private isAlreadyNormalized(payload: unknown): payload is HttpErrorBody {
    return (
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as Record<string, unknown>)['failureCode'] === 'string' &&
      typeof (payload as Record<string, unknown>)['message'] === 'string'
    );
  }

  private extractMessage(payload: unknown, fallback: string): string {
    if (typeof payload === 'string') {
      return payload;
    }
    if (typeof payload === 'object' && payload !== null && 'message' in payload) {
      const message = (payload as Record<string, unknown>)['message'];
      if (Array.isArray(message)) {
        return message.join('; ');
      }
      if (typeof message === 'string') {
        return message;
      }
    }
    return fallback;
  }

  /**
   * O corpo padrão do Nest para um `HttpException` genérico traz um campo
   * `error` textual ("Bad Request", "Not Found") — convertido para o mesmo
   * formato `UPPER_SNAKE_CASE` do resto dos failureCodes do domínio, em vez
   * de um único código genérico que esconderia a diferença entre, por
   * exemplo, payload malformado e rota inexistente.
   */
  private extractFailureCode(payload: unknown, status: number): string {
    if (typeof payload === 'object' && payload !== null && 'error' in payload) {
      const errorField = (payload as Record<string, unknown>)['error'];
      if (typeof errorField === 'string' && errorField.trim().length > 0) {
        return errorField
          .toUpperCase()
          .replace(/[^A-Z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '');
      }
    }
    return `HTTP_${status}`;
  }
}
