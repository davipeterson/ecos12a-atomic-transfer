// Sobe o sistema de verdade (processos, portas e logs em disco) e roda os 7 cenarios do roteiro.
import { spawn } from 'node:child_process';
import { setTimeout as dormir } from 'node:timers/promises';
import { PORTAS } from '../src/compartilhado/config.js';
import { chamar } from '../src/compartilhado/rpc.js';
import {
  ROTAS,
  type ContaRef,
  type Controle,
  type Decisao,
  type EstadoBancoVisao,
  type NomeProcesso,
} from '../src/compartilhado/tipos.js';

const real = (centavos: number) => `R$ ${(centavos / 100).toFixed(2).replace('.', ',')}`;
const ref = (conta: string): ContaRef => ({ banco: conta.startsWith('A') ? 'A' : 'B', conta });
let falhas = 0;

function verificar(descricao: string, ok: boolean): void {
  if (!ok) falhas++;
  console.log(`  ${ok ? 'OK ' : 'ERRO'} ${descricao}`);
}

async function esperar(condicao: () => Promise<boolean>, ms = 15000): Promise<void> {
  const limite = Date.now() + ms;
  while (!(await condicao())) {
    if (Date.now() > limite) throw new Error('tempo esgotado esperando uma condicao');
    await dormir(100);
  }
}

const noAr = (porta: number) =>
  chamar(porta, ROTAS.estado, { timeoutMs: 500 }).then(
    () => true,
    () => false,
  );
const esperarNoAr = (porta: number) => esperar(() => noAr(porta));
const esperarFora = (porta: number) => esperar(async () => !(await noAr(porta)));

const transferir = (de: string, para: string, valor: number) =>
  chamar<{ txId: string; decisao: Decisao; motivo?: string }>(
    PORTAS.coordenador,
    ROTAS.transferir,
    {
      corpo: { origem: ref(de), destino: ref(para), valor },
      timeoutMs: 15000,
    },
  );
const controlar = (c: Partial<Controle>) =>
  chamar(PORTAS.coordenador, ROTAS.controle, { corpo: c });
const comandar = (rota: string, alvo: NomeProcesso) =>
  chamar(PORTAS.painel, rota, { corpo: { alvo } });
const banco = async (id: 'A' | 'B') =>
  (await chamar<EstadoBancoVisao>(PORTAS[`banco${id}`], ROTAS.estado)).corpo;
const estadoTx = async (txId: string) =>
  (await chamar<{ estado: string }>(PORTAS.coordenador, `${ROTAS.transacao}/${txId}`)).corpo.estado;
const concluida = (txId: string) => esperar(async () => (await estadoTx(txId)) === 'CONCLUIDA');

async function saldo(conta: string): Promise<{ saldo: number; reservado: number }> {
  const contas = (await banco(ref(conta).banco)).contas;
  return contas.find((c) => c.conta === conta) ?? { saldo: NaN, reservado: NaN };
}

async function total(): Promise<number> {
  const contas = [...(await banco('A')).contas, ...(await banco('B')).contas];
  return contas.reduce((soma, c) => soma + c.saldo, 0);
}

async function normal(): Promise<string> {
  console.log('\n1. Transferencia normal: A1 -> B1, ' + real(10000));
  const [a, b] = [await saldo('A1'), await saldo('B1')];
  const r = await transferir('A1', 'B1', 10000);
  verificar(`decisao ${r.corpo.decisao} (tx ${r.corpo.txId})`, r.corpo.decisao === 'COMMIT');
  await concluida(r.corpo.txId);
  const [a2, b2] = [await saldo('A1'), await saldo('B1')];
  verificar(`A1 ${real(a.saldo)} -> ${real(a2.saldo)}`, a2.saldo === a.saldo - 10000);
  verificar(`B1 ${real(b.saldo)} -> ${real(b2.saldo)}`, b2.saldo === b.saldo + 10000);
  return r.corpo.txId;
}

async function recusas(): Promise<void> {
  console.log('\n2. Recusas: o banco vota NAO e nada muda');
  const antes = await total();
  const casos: [string, string, string, number, string][] = [
    ['saldo insuficiente', 'A1', 'B1', 9_000_000, 'SALDO_INSUFICIENTE'],
    ['conta inexistente', 'A1', 'B9', 100, 'CONTA_INEXISTENTE'],
    ['valor negativo', 'A1', 'B1', -500, 'VALOR_INVALIDO'],
  ];
  for (const [nome, de, para, valor, motivo] of casos) {
    const r = await transferir(de, para, valor);
    await concluida(r.corpo.txId);
    verificar(
      `${nome}: ${r.corpo.decisao} ${r.corpo.motivo}`,
      r.corpo.decisao === 'ABORT' && !!r.corpo.motivo?.includes(motivo),
    );
  }
  const reservado = (await saldo('A1')).reservado;
  verificar(
    `saldos intactos e nada reservado (total ${real(await total())})`,
    (await total()) === antes && reservado === 0,
  );
}

async function concorrencia(): Promise<void> {
  console.log(
    '\n3. Duas transferencias ao mesmo tempo na conta A1 (' + real((await saldo('A1')).saldo) + ')',
  );
  const [x, y] = await Promise.all([transferir('A1', 'B1', 60000), transferir('A1', 'B1', 60000)]);
  const decisoes = [x.corpo, y.corpo];
  await Promise.all(decisoes.map((d) => concluida(d.txId)));
  verificar(
    `uma passou e outra foi recusada: ${decisoes.map((d) => d.decisao).join(' e ')}`,
    decisoes.filter((d) => d.decisao === 'COMMIT').length === 1,
  );
  verificar(
    `motivo da recusada: ${decisoes.find((d) => d.decisao === 'ABORT')?.motivo}`,
    !!decisoes.find((d) => d.motivo?.includes('SALDO_INSUFICIENTE')),
  );
}

async function bancoCaiAntesDeVotar(): Promise<void> {
  console.log('\n4. Banco B cai antes de votar');
  const antes = await saldo('A1');
  await comandar(ROTAS.derrubar, 'bancoB');
  await esperarFora(PORTAS.bancoB);
  const r = await transferir('A1', 'B1', 2000);
  verificar(
    `sem resposta do banco B: ${r.corpo.decisao} ${r.corpo.motivo}`,
    r.corpo.decisao === 'ABORT' && !!r.corpo.motivo?.includes('TIMEOUT'),
  );
  await esperar(async () => (await saldo('A1')).reservado === 0);
  verificar(
    `A1 nada mudou e a reserva foi liberada (${real((await saldo('A1')).saldo)})`,
    (await saldo('A1')).saldo === antes.saldo,
  );
  await comandar(ROTAS.religar, 'bancoB');
  await esperarNoAr(PORTAS.bancoB);
  await concluida(r.corpo.txId);
  verificar(
    'B religou e recebeu o ABORT pendente',
    (await banco('B')).transacoes[r.corpo.txId] === 'ABORT',
  );
}

async function bancoCaiDepoisDeVotar(): Promise<void> {
  console.log('\n5. Banco A cai depois de votar SIM (decisao atrasada em 6 s)');
  await controlar({ atrasoMs: 6000 });
  const antes = await saldo('A1');
  const r = await transferir('A1', 'B1', 5000);
  await comandar(ROTAS.derrubar, 'bancoA');
  await esperarFora(PORTAS.bancoA);
  await comandar(ROTAS.religar, 'bancoA');
  await esperarNoAr(PORTAS.bancoA);
  const durante = await saldo('A1');
  const estado = (await banco('A')).transacoes[r.corpo.txId];
  verificar(
    `A religou, leu o log: ${estado} e reserva ${real(durante.reservado)} mantida`,
    estado === 'PRONTO' && durante.reservado === 5000,
  );
  await concluida(r.corpo.txId);
  verificar(
    `decisao chegou: A1 ${real(antes.saldo)} -> ${real((await saldo('A1')).saldo)}`,
    (await saldo('A1')).saldo === antes.saldo - 5000,
  );
  await controlar({ atrasoMs: 0 });
}

async function coordenadorCai(): Promise<void> {
  console.log('\n6a. Coordenador cai depois de gravar a decisao');
  const antes = await saldo('A1');
  await controlar({ falha: 'APOS_DECISAO' });
  const r = await transferir('A1', 'B1', 4000);
  await esperarFora(PORTAS.coordenador);
  await dormir(3500);
  const bloqueado = await saldo('A1');
  verificar(
    `coordenador fora; A1 segue com ${real(bloqueado.reservado)} reservados e tx ${(await banco('A')).transacoes[r.corpo.txId]}`,
    bloqueado.reservado === 4000 && (await banco('A')).transacoes[r.corpo.txId] === 'PRONTO',
  );
  await comandar(ROTAS.religar, 'coordenador');
  await esperarNoAr(PORTAS.coordenador);
  await concluida(r.corpo.txId);
  verificar(
    `ao religar releu o log e concluiu: A1 ${real(antes.saldo)} -> ${real((await saldo('A1')).saldo)}`,
    (await saldo('A1')).saldo === antes.saldo - 4000,
  );

  console.log('\n6b. Coordenador cai antes de decidir (aborto presumido)');
  const base = await saldo('A1');
  await controlar({ falha: 'ANTES_DECISAO' });
  await transferir('A1', 'B1', 1000).catch(() => undefined);
  await esperarFora(PORTAS.coordenador);
  verificar(
    `A1 com ${real((await saldo('A1')).reservado)} reservados enquanto o coordenador esta fora`,
    (await saldo('A1')).reservado === 1000,
  );
  await comandar(ROTAS.religar, 'coordenador');
  await esperarNoAr(PORTAS.coordenador);
  await esperar(async () => (await saldo('A1')).reservado === 0);
  verificar(
    `ao religar abortou: A1 continua ${real((await saldo('A1')).saldo)}`,
    (await saldo('A1')).saldo === base.saldo,
  );
}

async function idempotencia(txId: string): Promise<void> {
  console.log('\n7. Mensagens repetidas (tx do cenario 1: ' + txId + ')');
  const antes = await saldo('A1');
  const commit = await chamar(PORTAS.bancoA, ROTAS.commit, { corpo: { txId } });
  const prepare = await chamar<{ voto: string }>(PORTAS.bancoA, ROTAS.prepare, {
    corpo: { txId, conta: 'A1', tipo: 'DEBITO', valor: 10000 },
  });
  const abort = await chamar(PORTAS.bancoA, ROTAS.abort, { corpo: { txId } });
  const depois = await saldo('A1');
  verificar(
    `COMMIT repetido: status ${commit.status}, saldo igual`,
    commit.status === 200 && depois.saldo === antes.saldo,
  );
  verificar(
    `PREPARE repetido: voto ${prepare.corpo.voto}, sem nova reserva`,
    prepare.corpo.voto === 'SIM' && depois.reservado === 0,
  );
  verificar(`ABORT depois de COMMIT: recusado (status ${abort.status})`, abort.status === 409);
}

const sistema = spawn(process.execPath, ['--import', 'tsx', 'scripts/iniciar.ts', '--limpar'], {
  stdio: 'ignore',
});
try {
  await Promise.all([PORTAS.coordenador, PORTAS.bancoA, PORTAS.bancoB].map(esperarNoAr));
  const inicial = await total();
  console.log(`Sistema no ar. Dinheiro total nos dois bancos: ${real(inicial)}`);
  const txNormal = await normal();
  await recusas();
  await concorrencia();
  await bancoCaiAntesDeVotar();
  await bancoCaiDepoisDeVotar();
  await coordenadorCai();
  await idempotencia(txNormal);
  console.log('\nConservacao do dinheiro:');
  verificar(
    `total ${real(await total())} igual ao inicial ${real(inicial)}`,
    (await total()) === inicial,
  );
} finally {
  sistema.kill('SIGTERM');
}
console.log(
  falhas === 0 ? '\nTodos os cenarios passaram.' : `\n${falhas} verificacao(oes) falharam.`,
);
process.exit(falhas === 0 ? 0 : 1);
