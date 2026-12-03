// O que coordenador, bancos e painel compartilham: portas, log em disco e HTTP.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { createServer } from 'node:http';

const BASE = Number(process.env.PORTA_BASE ?? 4000);
export const PORTAS = { coordenador: BASE, A: BASE + 1, B: BASE + 2 };
export const PASTA_DADOS = process.env.DADOS ?? 'dados';

export type Decisao = 'COMMIT' | 'ABORT';

// Log: uma linha JSON por registro. So volta depois do fsync, ou seja,
// quando o registro ja esta no disco e sobrevive a uma queda.
export function gravar(nome: string, registro: object): void {
  mkdirSync(PASTA_DADOS, { recursive: true });
  const arquivo = openSync(`${PASTA_DADOS}/${nome}.log`, 'a');
  writeSync(arquivo, JSON.stringify(registro) + '\n');
  fsyncSync(arquivo);
  closeSync(arquivo);
}

export function ler<T>(nome: string): T[] {
  const caminho = `${PASTA_DADOS}/${nome}.log`;
  if (!existsSync(caminho)) return [];
  return readFileSync(caminho, 'utf8')
    .split('\n')
    .filter((linha) => linha !== '')
    .map((linha) => JSON.parse(linha) as T);
}

// Chama outro processo. Sem resposta em 3 s, ou processo fora do ar, gera erro.
export async function chamar<T>(porta: number, caminho: string, corpo?: object): Promise<T> {
  const resposta = await fetch(`http://127.0.0.1:${porta}${caminho}`, {
    method: corpo ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: corpo ? JSON.stringify(corpo) : undefined,
    signal: AbortSignal.timeout(3000),
  });
  return (await resposta.json()) as T;
}

// Servidor HTTP com JSON. Uma rota e "METODO /nome"; o que vem depois
// do nome na URL (ex.: /decisao/tx1) chega como parametro.
type Rota = (corpo: Record<string, unknown>, parametro: string) => unknown;

export function servir(porta: number, rotas: Record<string, Rota>): void {
  createServer(async (req, res) => {
    const [, nome, parametro = ''] = (req.url ?? '/').split('/');
    const rota = rotas[`${req.method} /${nome}`];
    let texto = '';
    for await (const pedaco of req) texto += pedaco;
    try {
      if (!rota) throw new Error('rota inexistente');
      const resultado = await rota(texto ? JSON.parse(texto) : {}, parametro);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(resultado ?? {}));
    } catch (erro) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ erro: String(erro) }));
    }
  }).listen(porta);
}

// Ultimos eventos do processo, para o painel mostrar. ts = horario em milissegundos.
export type Evento = { ts: number; texto: string };

export function criarEventos(): { lista: Evento[]; registrar: (texto: string) => void } {
  const lista: Evento[] = [];
  return {
    lista,
    registrar(texto) {
      lista.unshift({ ts: Date.now(), texto });
      lista.splice(30);
    },
  };
}
