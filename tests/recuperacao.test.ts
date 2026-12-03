import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Coordenador, opcoesPadrao, type OpcoesCoordenador } from '../src/coordenador.js';
import { chamar, servir } from '../src/compartilhado/rpc.js';
import type { Controle, Decisao } from '../src/compartilhado/tipos.js';

type Comportamento = 'SIM' | 'NAO' | 'MUDO';
const pedido = {
  origem: { banco: 'A', conta: 'A1' },
  destino: { banco: 'B', conta: 'B1' },
  valor: 100,
};
const fechaveis: { fechar(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(fechaveis.splice(0).map((f) => f.fechar()));
});

// Banco de mentira: registra o que recebeu e vota como mandado.
async function bancoFalso(comportamento: Comportamento = 'SIM') {
  const recebidas: string[] = [];
  const servidor = await servir(0, {
    'POST /prepare': () => {
      recebidas.push('prepare');
      if (comportamento === 'MUDO') return new Promise<never>(() => {});
      return {
        corpo:
          comportamento === 'SIM' ? { voto: 'SIM' } : { voto: 'NAO', motivo: 'SALDO_INSUFICIENTE' },
      };
    },
    'POST /commit': () => (recebidas.push('commit'), {}),
    'POST /abort': () => (recebidas.push('abort'), {}),
  });
  fechaveis.push(servidor);
  return { porta: servidor.porta, recebidas };
}

function novoCoordenador(arquivoLog: string, a: { porta: number }, b: { porta: number }) {
  const extra: Partial<OpcoesCoordenador> = {
    porta: 0,
    arquivoLog,
    bancos: { A: a.porta, B: b.porta },
    portaPainel: null,
    timeoutPrepareMs: 300,
    reenvioMs: 100,
  };
  const coordenador: Coordenador = new Coordenador(
    // a queda injetada so fecha o servidor: o processo de teste continua vivo
    opcoesPadrao({ ...extra, aoCair: () => void coordenador.fechar() }),
  );
  fechaveis.push(coordenador);
  return coordenador;
}

async function esperar(condicao: () => boolean | Promise<boolean>, ms = 3000) {
  const limite = Date.now() + ms;
  while (!(await condicao())) {
    if (Date.now() > limite) throw new Error('condicao nao atendida a tempo');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const logTmp = () => join(mkdtempSync(join(tmpdir(), 'coord-')), 'coordenador.log');
const estadoDe = async (porta: number, txId: string) =>
  (await chamar<{ estado: string }>(porta, `/transacao/${txId}`)).corpo.estado;
const transferir = (porta: number) =>
  chamar<{ txId: string; decisao: Decisao; motivo?: string }>(porta, '/transferir', {
    corpo: pedido,
  });
const controlar = (porta: number, c: Partial<Controle>) => chamar(porta, '/controle', { corpo: c });

describe('protocolo no coordenador', () => {
  it('todos SIM: grava COMMIT, envia aos dois e conclui', async () => {
    const [a, b] = [await bancoFalso(), await bancoFalso()];
    const coord = novoCoordenador(logTmp(), a, b);
    const porta = await coord.iniciar();
    const { corpo } = await transferir(porta);
    expect(corpo.decisao).toBe('COMMIT');
    await esperar(async () => (await estadoDe(porta, corpo.txId)) === 'CONCLUIDA');
    expect(a.recebidas).toEqual(['prepare', 'commit']);
    expect(b.recebidas).toEqual(['prepare', 'commit']);
  });

  it('um NAO: aborta e avisa os dois bancos', async () => {
    const [a, b] = [await bancoFalso('NAO'), await bancoFalso()];
    const porta = await novoCoordenador(logTmp(), a, b).iniciar();
    const { corpo } = await transferir(porta);
    expect(corpo).toMatchObject({ decisao: 'ABORT', motivo: 'BANCO_A: SALDO_INSUFICIENTE' });
    await esperar(() => a.recebidas.includes('abort') && b.recebidas.includes('abort'));
  });

  it('banco mudo: o timeout vira ABORT', async () => {
    const [a, b] = [await bancoFalso(), await bancoFalso('MUDO')];
    const porta = await novoCoordenador(logTmp(), a, b).iniciar();
    const { corpo } = await transferir(porta);
    expect(corpo).toMatchObject({ decisao: 'ABORT', motivo: 'BANCO_B: TIMEOUT' });
  });

  it('mesmo banco nos dois lados é recusado antes de começar', async () => {
    const [a, b] = [await bancoFalso(), await bancoFalso()];
    const porta = await novoCoordenador(logTmp(), a, b).iniciar();
    const r = await chamar(porta, '/transferir', {
      corpo: { ...pedido, destino: { banco: 'A', conta: 'A2' } },
    });
    expect(r.status).toBe(400);
    expect(a.recebidas).toEqual([]);
  });

  it('durante o atraso a decisão ainda não é revelada aos bancos', async () => {
    const [a, b] = [await bancoFalso(), await bancoFalso()];
    const porta = await novoCoordenador(logTmp(), a, b).iniciar();
    await controlar(porta, { atrasoMs: 400 });
    const { corpo } = await transferir(porta);
    const consulta = () =>
      chamar<{ decisao: string }>(porta, '/consultar-decisao', { corpo: { txId: corpo.txId } });
    expect((await consulta()).corpo.decisao).toBe('DESCONHECIDA');
    await esperar(async () => (await consulta()).corpo.decisao === 'COMMIT');
  });

  it('transação desconhecida: aborto presumido', async () => {
    const [a, b] = [await bancoFalso(), await bancoFalso()];
    const porta = await novoCoordenador(logTmp(), a, b).iniciar();
    const r = await chamar<{ decisao: string }>(porta, '/consultar-decisao', {
      corpo: { txId: 'tx-nunca' },
    });
    expect(r.corpo.decisao).toBe('ABORT');
  });
});

describe('recuperação do coordenador pelo log', () => {
  // Sobe um coordenador, programa a falha, faz uma transferência e espera a queda.
  async function cairCom(falha: Controle['falha']) {
    const [a, b] = [await bancoFalso(), await bancoFalso()];
    const arquivo = logTmp();
    const porta = await novoCoordenador(arquivo, a, b).iniciar();
    await controlar(porta, { falha });
    const resposta = await transferir(porta).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 250));
    const religar = async () => {
      const portaNova = await novoCoordenador(arquivo, a, b).iniciar();
      const estados = async () =>
        Object.values(
          (await chamar<{ transacoes: Record<string, string> }>(portaNova, '/estado')).corpo
            .transacoes,
        );
      await esperar(async () => (await estados()).every((e) => e === 'CONCLUIDA'));
    };
    return { a, b, resposta, religar };
  }

  it('cai depois de gravar a decisão: os bancos ficam sem resposta até religar', async () => {
    const { a, b, resposta, religar } = await cairCom('APOS_DECISAO');
    expect(resposta?.corpo.decisao).toBe('COMMIT');
    expect([a.recebidas, b.recebidas]).toEqual([['prepare'], ['prepare']]);
    await religar();
    expect([a.recebidas, b.recebidas]).toEqual([
      ['prepare', 'commit'],
      ['prepare', 'commit'],
    ]);
  });

  it('cai antes de decidir: ao religar, aborto presumido', async () => {
    const { a, b, resposta, religar } = await cairCom('ANTES_DECISAO');
    expect(resposta).toBeUndefined();
    await religar();
    expect([a.recebidas, b.recebidas]).toEqual([
      ['prepare', 'abort'],
      ['prepare', 'abort'],
    ]);
  });

  it('cai depois de avisar só um banco: o outro recebe ao religar e o primeiro ignora a repetição', async () => {
    const { a, b, religar } = await cairCom('APOS_PRIMEIRO_ENVIO');
    expect([a.recebidas, b.recebidas]).toEqual([['prepare', 'commit'], ['prepare']]);
    await religar();
    expect(b.recebidas).toEqual(['prepare', 'commit']);
    expect(a.recebidas).toEqual(['prepare', 'commit', 'commit']);
  });
});
