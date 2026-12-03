import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Banco, opcoesPadrao } from '../src/banco.js';
import { chamar, servir } from '../src/compartilhado/rpc.js';
import type { EstadoBancoVisao, Prepare } from '../src/compartilhado/tipos.js';

const fechaveis: { fechar(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(fechaveis.splice(0).map((f) => f.fechar()));
});

// Coordenador de mentira: responde sempre a mesma decisao nas consultas.
async function coordenadorFalso(decisao: string) {
  const resposta = { decisao };
  const servidor = await servir(0, { 'POST /consultar-decisao': () => ({ corpo: resposta }) });
  fechaveis.push(servidor);
  return { porta: servidor.porta, responder: (d: string) => (resposta.decisao = d) };
}

async function novoBanco(arquivoLog: string, portaCoordenador = 1) {
  const banco = new Banco(
    opcoesPadrao('A', {
      porta: 0,
      arquivoLog,
      portaPainel: null,
      portaCoordenador,
      contasIniciais: { A1: 1000, A2: 0 },
      consultaMs: 50,
      esperaMs: 0,
    }),
  );
  fechaveis.push(banco);
  return { porta: await banco.iniciar(), banco };
}

const logTmp = () => join(mkdtempSync(join(tmpdir(), 'banco-')), 'bancoA.log');
const debito = (txId: string, valor: number, conta = 'A1'): Prepare => ({
  txId,
  conta,
  tipo: 'DEBITO',
  valor,
});
const credito = (txId: string, valor: number, conta = 'A2'): Prepare => ({
  txId,
  conta,
  tipo: 'CREDITO',
  valor,
});
const preparar = (porta: number, p: Prepare) =>
  chamar<{ voto: string; motivo?: string }>(porta, '/prepare', { corpo: p });
const decidir = (porta: number, rota: '/commit' | '/abort', txId: string) =>
  chamar(porta, rota, { corpo: { txId } });
const estado = async (porta: number) => (await chamar<EstadoBancoVisao>(porta, '/estado')).corpo;
const conta = async (porta: number, nome: string) =>
  (await estado(porta)).contas.find((c) => c.conta === nome);
const esperar = async (condicao: () => Promise<boolean>) => {
  const limite = Date.now() + 3000;
  while (!(await condicao())) {
    if (Date.now() > limite) throw new Error('condicao nao atendida a tempo');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('votação', () => {
  it('vota NAO com o motivo certo', async () => {
    const { porta } = await novoBanco(logTmp());
    expect((await preparar(porta, debito('t1', 5000))).corpo.motivo).toBe('SALDO_INSUFICIENTE');
    expect((await preparar(porta, debito('t2', 10, 'A9'))).corpo.motivo).toBe('CONTA_INEXISTENTE');
    for (const valor of [0, -5, 1.5]) {
      expect((await preparar(porta, debito('t3', valor))).corpo.motivo).toBe('VALOR_INVALIDO');
    }
  });

  it('vota SIM e reserva o valor sem mexer no saldo', async () => {
    const { porta } = await novoBanco(logTmp());
    expect((await preparar(porta, debito('t1', 400))).corpo.voto).toBe('SIM');
    expect(await conta(porta, 'A1')).toEqual({
      conta: 'A1',
      saldo: 1000,
      reservado: 400,
      disponivel: 600,
    });
  });

  it('duas reservas simultâneas na mesma conta: só passa a que cabe no saldo', async () => {
    const { porta } = await novoBanco(logTmp());
    const votos = await Promise.all([
      preparar(porta, debito('t1', 700)),
      preparar(porta, debito('t2', 700)),
    ]);
    expect(votos.map((v) => v.corpo.voto).sort()).toEqual(['NAO', 'SIM']);
  });
});

describe('decisão', () => {
  it('COMMIT debita, credita e libera a reserva', async () => {
    const { porta } = await novoBanco(logTmp());
    await preparar(porta, debito('t1', 400));
    await preparar(porta, credito('t2', 300));
    await decidir(porta, '/commit', 't1');
    await decidir(porta, '/commit', 't2');
    expect(await conta(porta, 'A1')).toMatchObject({ saldo: 600, reservado: 0 });
    expect(await conta(porta, 'A2')).toMatchObject({ saldo: 300 });
  });

  it('ABORT libera a reserva e o saldo não muda', async () => {
    const { porta } = await novoBanco(logTmp());
    await preparar(porta, debito('t1', 400));
    await decidir(porta, '/abort', 't1');
    expect(await conta(porta, 'A1')).toMatchObject({ saldo: 1000, reservado: 0 });
  });
});

describe('idempotência', () => {
  it('PREPARE e COMMIT repetidos não reservam nem aplicam duas vezes', async () => {
    const { porta } = await novoBanco(logTmp());
    await preparar(porta, debito('t1', 400));
    expect((await preparar(porta, debito('t1', 400))).corpo.voto).toBe('SIM');
    expect((await conta(porta, 'A1'))?.reservado).toBe(400);
    await decidir(porta, '/commit', 't1');
    expect((await decidir(porta, '/commit', 't1')).status).toBe(200);
    expect((await conta(porta, 'A1'))?.saldo).toBe(600);
  });

  it('decisão contrária à já aplicada é recusada', async () => {
    const { porta } = await novoBanco(logTmp());
    await preparar(porta, debito('t1', 400));
    await decidir(porta, '/commit', 't1');
    expect((await decidir(porta, '/abort', 't1')).status).toBe(409);
  });

  it('ABORT que chega antes do PREPARE faz o PREPARE atrasado ser recusado', async () => {
    const { porta } = await novoBanco(logTmp());
    await decidir(porta, '/abort', 't1');
    const voto = await preparar(porta, debito('t1', 400));
    expect(voto.corpo).toEqual({ voto: 'NAO', motivo: 'TRANSACAO_ABORTADA' });
  });
});

describe('recuperação do banco pelo log', () => {
  it('religa com saldos corretos e reserva mantida', async () => {
    const arquivo = logTmp();
    const antes = await novoBanco(arquivo);
    await preparar(antes.porta, debito('t1', 400));
    await decidir(antes.porta, '/commit', 't1');
    await preparar(antes.porta, debito('t2', 100));
    await antes.banco.fechar();

    const { porta } = await novoBanco(arquivo);
    expect(await conta(porta, 'A1')).toMatchObject({ saldo: 600, reservado: 100 });
    expect((await estado(porta)).transacoes).toEqual({ t1: 'COMMIT', t2: 'PRONTO' });
  });

  it('PRONTO sem decisão fica bloqueado até o coordenador responder', async () => {
    const arquivo = logTmp();
    const antes = await novoBanco(arquivo);
    await preparar(antes.porta, debito('t1', 400));
    await antes.banco.fechar();

    const coordenador = await coordenadorFalso('DESCONHECIDA');
    const { porta } = await novoBanco(arquivo, coordenador.porta);
    await new Promise((r) => setTimeout(r, 200));
    expect((await estado(porta)).transacoes['t1']).toBe('PRONTO');

    coordenador.responder('COMMIT');
    await esperar(async () => (await estado(porta)).transacoes['t1'] === 'COMMIT');
    expect(await conta(porta, 'A1')).toMatchObject({ saldo: 600, reservado: 0 });
  });
});
