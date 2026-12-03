# ecos12a-atomic-transfer

Transferência atômica entre dois bancos com **commit em duas fases (2PC)**.
O dinheiro só sai de um banco e entra no outro se os dois disserem sim; se qualquer coisa falhar, tudo volta como estava.

Trabalho de Laboratório de Sistemas Distribuídos (ECOS12A), feito por Davi de Souza Peterson ([@davipeterson](https://github.com/davipeterson)) e Nicole Micheletti ([@nic-mic](https://github.com/nic-mic)).

## Como rodar

Requer Node 22 ou superior.

```bash
npm install
npm run iniciar              # sobe coordenador, bancos A e B e o painel
npm run iniciar -- --limpar  # igual, mas zera os logs e volta aos saldos iniciais
```

Abra http://localhost:4010. Outros comandos:

```bash
npm run cenarios   # sobe tudo e roda os 7 cenários de verdade (derruba e religa processos)
npm test           # testes com Vitest
npm run typecheck && npm run lint && npm run format:check && npm run build
```

## Arquitetura

```mermaid
flowchart LR
  cliente["Cliente / painel"] -->|POST /transferir| coord["Coordenador :4000"]
  coord -->|PREPARE, COMMIT, ABORT| a["Banco A :4001"]
  coord -->|PREPARE, COMMIT, ABORT| b["Banco B :4002"]
  a -. CONSULTAR_DECISAO .-> coord
  b -. CONSULTAR_DECISAO .-> coord
  coord -.->|eventos| painel["Painel :4010"]
  a -.->|eventos| painel
  b -.->|eventos| painel
```

São três processos separados, cada um com sua porta e seu log em `dados/<processo>.log` (uma linha JSON por registro). O painel só observa e comanda: a lógica distribuída continua funcionando sem ele. Cada banco tem uma conta (`A1` no A, `B1` no B) e os valores ficam em **centavos inteiros**.

## Protocolo

**Fase 1, votação.** O coordenador cria o `txId`, grava `INICIADA` no log e envia `PREPARE` ao banco da origem (débito) e ao do destino (crédito), cada um com timeout de 3 s. O banco confere se a conta existe, se o valor é inteiro e positivo e, no débito, se o saldo disponível (saldo menos reservado) cobre o valor. Se tudo estiver certo, reserva o valor, grava `PRONTO` e responde `SIM`; senão responde `NAO` com o motivo.

**Fase 2, decisão.** Com dois `SIM` o coordenador grava `COMMIT` no log e só então envia `COMMIT` aos bancos. Qualquer `NAO` ou timeout vira `ABORT`, também gravado antes de enviado. Cada banco aplica ou desfaz a reserva, grava o resultado e responde. Com as duas respostas, o coordenador grava `CONCLUIDA`.

Quem votou `SIM` não decide sozinho, e a decisão vai para o log antes de qualquer envio.

| Situação                                   | O que acontece                      | Ação                                                    |
| ------------------------------------------ | ----------------------------------- | ------------------------------------------------------- |
| Banco cai antes de votar                   | Sem resposta ao `PREPARE`           | Timeout de 3 s, coordenador decide `ABORT`              |
| Banco cai depois de votar `SIM`            | Ao religar, o log tem `PRONTO`      | Mantém a reserva e pergunta ao coordenador até resposta |
| Coordenador cai antes de decidir           | Ao religar, o log tem só `INICIADA` | Aborto presumido: grava `ABORT` e avisa os bancos       |
| Coordenador cai depois de gravar a decisão | Bancos bloqueados com a reserva     | Ao religar, relê o log e reenvia a decisão              |
| Mensagem de decisão chega duas vezes       | Mesmo `txId` já resolvido           | O banco ignora a repetição (idempotência)               |

Mensagens (JSON sobre HTTP): `PREPARE {txId, conta, tipo, valor}` → `{voto, motivo?}`; `COMMIT {txId}`; `ABORT {txId}`; `CONSULTAR_DECISAO {txId}` → `{decisao: COMMIT | ABORT | DESCONHECIDA}`. O contrato completo está em `src/compartilhado/tipos.ts`.

### Decisões de projeto

- Transferência dentro do mesmo banco é recusada pelo coordenador antes de começar (o escopo é entre bancos diferentes).
- O coordenador responde ao cliente quando a decisão está gravada; se ele cair no meio, o cliente consulta `GET /transacao/:txId`.
- Para a demonstração, o coordenador aceita um atraso entre gravar e enviar a decisão e uma falha injetada que derruba o processo de verdade (`POST /controle`). Durante o atraso ele não revela a decisão nem às consultas dos bancos.
- Duas transferências simultâneas na mesma conta não se intercalam: o banco confere o saldo e reserva sem nenhum `await` no meio.

## Estrutura

| Arquivo                                          | O que faz                                                             |
| ------------------------------------------------ | --------------------------------------------------------------------- |
| `src/compartilhado/tipos.ts`                     | mensagens, estados, registros de log e eventos do painel              |
| `src/compartilhado/log.ts`                       | gravar (com `fsync`) e reler o log                                    |
| `src/compartilhado/rpc.ts`                       | chamada HTTP com timeout, servidor JSON e envio de eventos            |
| `src/compartilhado/config.ts`                    | portas e tempos                                                       |
| `src/coordenador.ts`                             | as duas fases, timeout, decisão, recuperação, atraso e falha injetada |
| `src/banco.ts`                                   | contas, reserva, aplicar, desfazer, recuperação e idempotência        |
| `scripts/iniciar.ts`                             | sobe os processos e faz o papel de supervisor (derrubar e religar)    |
| `scripts/cenarios.ts`                            | roda os 7 cenários contra os processos reais                          |
| `src/painel/servidor.ts`                         | recebe eventos e os envia ao navegador em tempo real                  |
| `src/painel/index.html`, `app.ts`, `estilos.css` | formulário, cartões de estado, transações, linha do tempo e botões    |
| `tests/`                                         | Vitest: protocolo no banco, coordenador e recuperação pelo log        |

## Cenários

`npm run cenarios` executa, nesta ordem: (1) transferência normal; (2) recusas por saldo, conta inexistente e valor negativo; (3) duas transferências ao mesmo tempo na mesma conta; (4) banco cai antes de votar; (5) banco cai depois de votar `SIM`; (6) coordenador cai depois de gravar a decisão e, em outra transação, antes de decidir; (7) mensagens repetidas. Ao final confere que o dinheiro total não mudou.

![Painel no início](docs/img/painel-normal.png)

![Coordenador caiu e os bancos ficaram bloqueados](docs/img/painel-coordenador-caiu.png)

## Deploy

O `render.yaml` descreve um serviço gratuito no Render que roda `npm run iniciar` (os três processos e o painel no mesmo contêiner; só o painel fica público). No Render: **New > Blueprint** e escolha este repositório. O plano gratuito dorme após 15 minutos sem acesso e o disco é efêmero, então os logs zeram quando ele reinicia.

## Issues e pull requests

Todos os PRs vão para a branch `integracao`; no fim, um PR final leva `integracao` para a `main`.

| Branch                                | Autor        | Issue | PR  |
| ------------------------------------- | ------------ | ----- | --- |
| `chore/estrutura-projeto`             | os dois      | #1    | #13 |
| `feat/contrato-base`                  | os dois      | #2    | #14 |
| `ci/github-actions`                   | os dois      | #3    | #15 |
| `feat/coordenador-2pc`                | davipeterson | #4    | #16 |
| `feat/coordenador-recuperacao`        | davipeterson | #5    | #17 |
| `feat/atraso-falha-injetada`          | davipeterson | #6    | #18 |
| `test/recuperacao`                    | davipeterson | #7    | #19 |
| `feat/painel-servidor`                | davipeterson | #8    | #20 |
| `feat/supervisor-iniciar`             | davipeterson | #9    | #21 |
| `feat/cenarios`                       | davipeterson | #10   | #22 |
| `chore/deploy-render`                 | davipeterson | #11   | #23 |
| `docs/readme-final`                   | davipeterson | #12   | #24 |
| `feat/banco-reserva`                  | nic-mic      | #25   | #29 |
| `feat/banco-recuperacao-idempotencia` | nic-mic      | #26   | #30 |
| `test/protocolo`                      | nic-mic      | #27   | #31 |
| `feat/painel-interface`               | nic-mic      | #28   | #32 |

O PR final (`integracao` para `main`) é o #33.
