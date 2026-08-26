#!/bin/sh
# Executado automaticamente pelo LocalStack (via /etc/localstack/init/ready.d)
# assim que o serviço SQS fica pronto — não precisa de um passo manual de
# "criar fila" depois do `docker compose up`.
set -eu

ENDPOINT="http://localhost:4566"
REGION="us-east-1"

echo "[localstack-init] criando filas SQS FIFO..."

# DLQ primeiro — a fila principal referencia o ARN dela na RedrivePolicy.
aws --endpoint-url="$ENDPOINT" --region="$REGION" sqs create-queue \
  --queue-name wager-transactions-dlq.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=true

DLQ_ARN=$(aws --endpoint-url="$ENDPOINT" --region="$REGION" sqs get-queue-attributes \
  --queue-url "$ENDPOINT/000000000000/wager-transactions-dlq.fifo" \
  --attribute-names QueueArn --query 'Attributes.QueueArn' --output text)

# Fila principal de ingestão de WagerTransaction. maxReceiveCount=5: depois
# de 5 tentativas de entrega sem ack (ver seção 7.1 — falhas transitórias),
# a mensagem vai para a DLQ em vez de ficar reentregando pra sempre.
#
# ContentBasedDeduplication=true é uma camada EXTRA de defesa (dedup por
# conteúdo dentro da janela de 5 min do SQS) — não é a nossa garantia real de
# idempotência (essa é a constraint UNIQUE no Postgres, seção 5). É
# defesa em profundidade, não o mecanismo principal.
aws --endpoint-url="$ENDPOINT" --region="$REGION" sqs create-queue \
  --queue-name wager-transactions.fifo \
  --attributes "{
    \"FifoQueue\": \"true\",
    \"ContentBasedDeduplication\": \"true\",
    \"RedrivePolicy\": \"{\\\"deadLetterTargetArn\\\":\\\"$DLQ_ARN\\\",\\\"maxReceiveCount\\\":\\\"5\\\"}\"
  }"

# Fila de saída para os eventos de integração que o worker de outbox publica
# (WagerTransactionProcessed, WalletBalanceChanged, etc. — seção 11).
aws --endpoint-url="$ENDPOINT" --region="$REGION" sqs create-queue \
  --queue-name integration-events.fifo \
  --attributes FifoQueue=true,ContentBasedDeduplication=true

echo "[localstack-init] filas criadas com sucesso."
