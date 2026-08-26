import { UnknownPersistedEnumValueError } from './mapper.errors';

/**
 * Valida que uma string vinda de uma coluna do banco é de fato um membro do
 * enum de domínio esperado, antes de fazer o cast. `Object.values()` num
 * enum de string do TS devolve exatamente os valores literais (não os nomes
 * das chaves), que é o que está armazenado nas colunas TEXT.
 */
export function parseEnumValue<T extends string>(
  enumObject: Record<string, T>,
  raw: string,
  context: string,
): T {
  const validValues = Object.values(enumObject);
  if (!validValues.includes(raw as T)) {
    throw new UnknownPersistedEnumValueError(context, raw, validValues);
  }
  return raw as T;
}
