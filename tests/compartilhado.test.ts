import { mkdtempSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Log } from '../src/compartilhado/log.js';
import { chamar, ErroRpc, servir, type ServidorRpc } from '../src/compartilhado/rpc.js';

describe('log', () => {
  it('grava e relê registros na ordem', () => {
    const log = new Log<{ n: number }>(join(mkdtempSync(join(tmpdir(), 'log-')), 'a.log'));
    log.gravar({ n: 1 });
    log.gravar({ n: 2 });
    expect(log.ler()).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('ignora a linha incompleta deixada por uma queda no meio da escrita', () => {
    const caminho = join(mkdtempSync(join(tmpdir(), 'log-')), 'b.log');
    const log = new Log<{ n: number }>(caminho);
    log.gravar({ n: 1 });
    appendFileSync(caminho, '{"n":');
    expect(log.ler()).toEqual([{ n: 1 }]);
  });

  it('arquivo inexistente é log vazio', () => {
    expect(new Log(join(tmpdir(), 'nao-existe-' + Date.now(), 'x.log')).ler()).toEqual([]);
  });
});

describe('rpc', () => {
  let servidor: ServidorRpc | undefined;
  afterEach(async () => {
    await servidor?.fechar();
    servidor = undefined;
  });

  it('GET e POST com JSON, e parametro de rota', async () => {
    servidor = await servir(0, {
      'POST /soma': ({ corpo }) => ({ corpo: { r: (corpo as { a: number; b: number }).a + 2 } }),
      'GET /item': ({ parametro }) => ({ corpo: { id: parametro } }),
    });
    expect((await chamar(servidor.porta, '/soma', { corpo: { a: 1, b: 2 } })).corpo).toEqual({
      r: 3,
    });
    expect((await chamar(servidor.porta, '/item/abc')).corpo).toEqual({ id: 'abc' });
  });

  it('rota inexistente responde 404', async () => {
    servidor = await servir(0, {});
    expect((await chamar(servidor.porta, '/x')).status).toBe(404);
  });

  it('estoura o timeout quando o servidor nao responde', async () => {
    servidor = await servir(0, { 'GET /lento': () => new Promise(() => {}) });
    await expect(chamar(servidor.porta, '/lento', { timeoutMs: 100 })).rejects.toBeInstanceOf(
      ErroRpc,
    );
  });

  it('conexao recusada vira ErroRpc', async () => {
    await expect(chamar(1, '/x', { timeoutMs: 300 })).rejects.toBeInstanceOf(ErroRpc);
  });
});
