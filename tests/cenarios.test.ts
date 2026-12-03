// Os cenarios do trabalho, rodando contra os processos de verdade:
// sobe tudo pelo iniciar.ts e usa as mesmas rotas que o painel usa.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as dormir } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { chamar } from '../src/comum.js';

const PAINEL = 5010;
const BANCO_A = 5001;

type Banco = { saldo: number; reservado: number; transacoes: Record<string, { estado: string }> };
type Estado = {
  coordenador: { transacoes: { txId: string; estado: string }[] } | null;
  A: Banco | null;
  B: Banco | null;
};

const painel = <T>(caminho: string, corpo: object = {}) => chamar<T>(PAINEL, caminho, corpo);
const estado = () => painel<Estado>('/estado');
const transferir = (de: 'A' | 'B', valor: number) =>
  painel<{ txId: string; decisao: string; erro?: string }>('/transferir', { de, valor });

async function esperar(condicao: (e: Estado) => boolean): Promise<Estado> {
  for (let i = 0; i < 100; i++) {
    const e = await estado().catch(() => null);
    if (e && condicao(e)) return e;
    await dormir(200);
  }
  throw new Error('a condicao nao aconteceu a tempo');
}

const tudoNoAr = (e: Estado) => !!(e.coordenador && e.A && e.B);
const concluida = (txId: string) => (e: Estado) =>
  e.coordenador?.transacoes.find((tx) => tx.txId === txId)?.estado === 'CONCLUIDA';
const ultimaTx = (e: Estado) => e.coordenador?.transacoes.at(-1)?.txId ?? '';

let sistema: ChildProcess;

beforeAll(async () => {
  const env = {
    ...process.env,
    PORTA_BASE: '5000',
    PORT: String(PAINEL),
    DADOS: mkdtempSync(`${tmpdir()}/ecos12a-`),
  };
  sistema = spawn(process.execPath, ['--import', 'tsx', 'src/iniciar.ts'], {
    env,
    stdio: 'ignore',
  });
  await esperar(tudoNoAr);
});

afterAll(() => {
  sistema.kill('SIGTERM');
});

test('1. transferencia normal: os dois votam SIM e o dinheiro muda de banco', async () => {
  const r = await transferir('A', 10000);
  expect(r.decisao).toBe('COMMIT');
  const e = await esperar(concluida(r.txId));
  expect([e.A?.saldo, e.B?.saldo]).toEqual([90000, 90000]);
});

test('2. saldo insuficiente: o banco A vota NAO e nada muda', async () => {
  const r = await transferir('A', 9000000);
  expect(r.decisao).toBe('ABORT');
  const e = await esperar(concluida(r.txId));
  expect([e.A?.saldo, e.A?.reservado, e.B?.saldo]).toEqual([90000, 0, 90000]);
});

test('3. duas transferencias ao mesmo tempo: a reserva impede gastar o mesmo dinheiro', async () => {
  const [x, y] = await Promise.all([transferir('A', 60000), transferir('A', 60000)]);
  expect([x.decisao, y.decisao].sort()).toEqual(['ABORT', 'COMMIT']);
  const e = await esperar((e) => concluida(x.txId)(e) && concluida(y.txId)(e));
  expect([e.A?.saldo, e.B?.saldo]).toEqual([30000, 150000]);
});

test('4. banco B fora do ar: sem voto, o coordenador decide ABORT', async () => {
  await painel('/derrubar/B');
  const r = await transferir('A', 1000);
  expect(r.decisao).toBe('ABORT');
  await painel('/religar/B');
  const e = await esperar(concluida(r.txId)); // B volta e recebe o ABORT reenviado
  expect([e.A?.saldo, e.A?.reservado, e.B?.saldo]).toEqual([30000, 0, 150000]);
});

test('5. coordenador cai depois de gravar COMMIT: bancos esperam e ele reenvia ao voltar', async () => {
  await painel('/falha', { ponto: 'DEPOIS_DA_DECISAO' });
  expect((await transferir('B', 5000)).erro).toBeDefined();
  let e = await esperar((e) => !e.coordenador);
  const txId = Object.keys(e.B?.transacoes ?? {}).at(-1) ?? '';
  expect([e.A?.transacoes[txId]?.estado, e.B?.transacoes[txId]?.estado, e.B?.reservado]).toEqual([
    'PRONTO',
    'PRONTO',
    5000,
  ]);

  await painel('/religar/coordenador');
  e = await esperar(concluida(txId));
  expect([e.A?.saldo, e.B?.saldo, e.B?.reservado]).toEqual([35000, 145000, 0]);
});

test('6. coordenador cai antes de decidir: ao voltar aplica aborto presumido', async () => {
  await painel('/falha', { ponto: 'ANTES_DA_DECISAO' });
  expect((await transferir('A', 2000)).erro).toBeDefined();
  await esperar((e) => !e.coordenador);

  await painel('/religar/coordenador');
  const e = await esperar((e) => tudoNoAr(e) && concluida(ultimaTx(e))(e));
  expect(e.A?.transacoes[ultimaTx(e)]?.estado).toBe('ABORT');
  expect([e.A?.saldo, e.A?.reservado]).toEqual([35000, 0]);
});

test('7. banco A cai depois de votar SIM: ao voltar le o log e mantem a reserva', async () => {
  await painel('/falha', { ponto: 'DEPOIS_DA_DECISAO' });
  await transferir('A', 3000);
  await esperar((e) => !e.coordenador);
  await painel('/derrubar/A');
  await painel('/religar/A');
  let e = await esperar((e) => !!e.A);
  const txId = Object.keys(e.A?.transacoes ?? {}).at(-1) ?? '';
  expect([e.A?.transacoes[txId]?.estado, e.A?.reservado]).toEqual(['PRONTO', 3000]);

  await painel('/religar/coordenador');
  e = await esperar(concluida(txId));
  expect([e.A?.saldo, e.A?.reservado]).toEqual([32000, 0]);
});

test('8. mensagem repetida: o banco responde igual e nao aplica de novo', async () => {
  const e = await estado();
  const txId = ultimaTx(e);
  await chamar(BANCO_A, '/decisao', { txId, decisao: 'COMMIT' });
  const voto = await chamar<{ voto: string }>(BANCO_A, '/prepare', {
    txId,
    tipo: 'DEBITO',
    valor: 3000,
  });
  expect(voto.voto).toBe('SIM');
  expect((await estado()).A?.saldo).toBe(32000);
});

test('no fim, o total de dinheiro e o mesmo do inicio', async () => {
  const e = await estado();
  expect((e.A?.saldo ?? 0) + (e.B?.saldo ?? 0)).toBe(180000);
});
