# ecos12a-atomic-transfer

Transferência atômica entre dois bancos com **commit em duas fases (2PC)**: o dinheiro só sai de um banco e entra no outro se os dois concordarem. Se algo falhar no meio, nada muda.

Trabalho de Laboratório de Sistemas Distribuídos (ECOS12A), de Davi de Souza Peterson ([@davipeterson](https://github.com/davipeterson)) e Nicole Micheletti ([@nic-mic](https://github.com/nic-mic)).

## Como rodar

Requer Node 22 ou superior.

```bash
npm install
npm run iniciar              # sobe coordenador, banco A, banco B e o painel
npm run iniciar -- --limpar  # o mesmo, apagando os logs (saldos voltam ao inicial)
npm run cenarios             # roda os cenarios de teste contra os processos reais
```

Painel: http://localhost:4010

## Arquivos

| Arquivo                  | O que faz                                                           |
| ------------------------ | ------------------------------------------------------------------- |
| `src/comum.ts`           | portas, log em disco (com `fsync`) e funções de HTTP                |
| `src/coordenador.ts`     | as duas fases, a decisão, o reenvio e a recuperação pelo log        |
| `src/banco.ts`           | voto, reserva do saldo, aplicação da decisão e recuperação pelo log |
| `src/iniciar.ts`         | sobe os três processos, serve o painel e derruba/religa processos   |
| `src/painel.html`        | a tela: saldos, transferência, quedas, transações e eventos         |
| `tests/cenarios.test.ts` | os cenários abaixo, rodando contra os processos de verdade          |

Coordenador (porta 4000), banco A (4001) e banco B (4002) são processos separados que conversam por HTTP com JSON. Cada um tem seu log em `dados/`. O banco A começa com R$ 1000,00 e o banco B com R$ 800,00; os valores são guardados em centavos.

## Protocolo

1. O coordenador grava `INICIADA` no log.
2. **Fase 1:** pede o voto aos dois bancos (`/prepare`). O banco de origem confere se o saldo disponível cobre o valor e reserva esse valor. Cada banco grava `PRONTO` e vota `SIM`, ou vota `NAO`. Sem resposta em 3 s conta como `NAO`.
3. O coordenador decide: dois `SIM` dão `COMMIT`, qualquer outra coisa dá `ABORT`. **A decisão é gravada no log antes de ser enviada.**
4. **Fase 2:** envia a decisão aos bancos (`/decisao`). Cada banco grava e aplica. Com as duas confirmações, o coordenador grava `CONCLUIDA`. Enquanto algum banco não confirmar, ele reenvia a cada 2 s.

Disponível = saldo − reservado. A reserva impede que duas transferências ao mesmo tempo usem o mesmo dinheiro.

## Falhas

| Situação                                   | O que acontece                                                              |
| ------------------------------------------ | --------------------------------------------------------------------------- |
| Banco fora do ar na votação                | Sem voto, o coordenador decide `ABORT` e reenvia até o banco voltar         |
| Banco cai depois de votar `SIM`            | Ao voltar, relê o log, mantém a reserva e pergunta a decisão ao coordenador |
| Coordenador cai antes de decidir           | Ao voltar, acha só `INICIADA` no log e decide `ABORT` (aborto presumido)    |
| Coordenador cai depois de gravar a decisão | Os bancos ficam bloqueados esperando; ao voltar, ele relê o log e reenvia   |
| Mensagem repetida                          | O banco reconhece o `txId` e não aplica de novo (idempotência)              |

O bloqueio da quarta linha é a limitação conhecida do 2PC: quem votou `SIM` não pode decidir sozinho.

## Deploy

O `render.yaml` publica tudo num serviço gratuito do Render (New > Blueprint). O plano gratuito desliga após 15 minutos sem acesso e apaga os logs ao reiniciar.
