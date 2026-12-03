import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PORTAS } from './config.js';
import { ROTAS, type CorpoEvento, type EventoPainel, type Processo } from './tipos.js';

export class ErroRpc extends Error {}

export interface OpcoesChamada {
  metodo?: 'GET' | 'POST';
  corpo?: unknown;
  timeoutMs?: number;
}
export interface RespostaRpc<T> {
  status: number;
  corpo: T;
}

// Chamada HTTP com timeout. Rede fora, recusa de conexao e timeout viram ErroRpc.
export async function chamar<T = unknown>(
  porta: number,
  rota: string,
  opcoes: OpcoesChamada = {},
): Promise<RespostaRpc<T>> {
  const { corpo, timeoutMs = 3000 } = opcoes;
  const metodo = opcoes.metodo ?? (corpo === undefined ? 'GET' : 'POST');
  try {
    const resposta = await fetch(`http://127.0.0.1:${porta}${rota}`, {
      method: metodo,
      headers: corpo === undefined ? undefined : { 'content-type': 'application/json' },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const texto = await resposta.text();
    return { status: resposta.status, corpo: (texto ? JSON.parse(texto) : undefined) as T };
  } catch (e) {
    throw new ErroRpc(`falha em ${porta}${rota}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export interface Requisicao {
  corpo: unknown;
  parametro: string; // o que vem depois do primeiro segmento, ex.: /transacao/<txId>
}
export interface RespostaHandler {
  status?: number;
  corpo?: unknown;
}
export type Handler = (req: Requisicao) => RespostaHandler | Promise<RespostaHandler>;

export interface ServidorRpc {
  porta: number;
  fechar(): Promise<void>; // corta as conexoes na hora, como uma queda
}

async function lerCorpo(req: IncomingMessage): Promise<string> {
  const pedacos: Buffer[] = [];
  for await (const pedaco of req) pedacos.push(pedaco as Buffer);
  return Buffer.concat(pedacos).toString('utf8');
}

function responder(res: ServerResponse, status: number, corpo: unknown): void {
  const texto = corpo === undefined ? '' : JSON.stringify(corpo);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(texto);
}

async function tratar(
  req: IncomingMessage,
  res: ServerResponse,
  rotas: Record<string, Handler>,
): Promise<void> {
  try {
    const caminho = new URL(req.url ?? '/', 'http://local').pathname;
    const [, primeiro = '', ...resto] = caminho.split('/');
    const handler = rotas[`${req.method} ${caminho}`] ?? rotas[`${req.method} /${primeiro}`];
    if (!handler) return responder(res, 404, { erro: 'ROTA_INEXISTENTE' });
    const texto = await lerCorpo(req);
    let corpo: unknown;
    try {
      corpo = texto ? JSON.parse(texto) : undefined;
    } catch {
      return responder(res, 400, { erro: 'JSON_INVALIDO' });
    }
    const r = await handler({ corpo, parametro: decodeURIComponent(resto.join('/')) });
    responder(res, r.status ?? 200, r.corpo);
  } catch (e) {
    if (!res.headersSent) responder(res, 500, { erro: e instanceof Error ? e.message : String(e) });
  }
}

// Servidor HTTP/JSON minimo. porta 0 escolhe uma porta livre.
export function servir(porta: number, rotas: Record<string, Handler>): Promise<ServidorRpc> {
  const servidor = createServer((req, res) => void tratar(req, res, rotas));
  return new Promise((resolve, reject) => {
    servidor.once('error', reject);
    servidor.listen(porta, '127.0.0.1', () => {
      resolve({
        porta: (servidor.address() as AddressInfo).port,
        fechar: () =>
          new Promise<void>((ok) => {
            servidor.close(() => ok());
            servidor.closeAllConnections();
          }),
      });
    });
  });
}

// Envia um evento ao painel sem nunca falhar: o painel so observa.
export async function emitir(
  processo: Processo,
  corpo: CorpoEvento,
  portaPainel: number | null = PORTAS.painel,
): Promise<void> {
  if (portaPainel === null) return;
  const evento: EventoPainel = { ...corpo, ts: Date.now(), processo };
  try {
    await chamar(portaPainel, ROTAS.evento, { corpo: evento, timeoutMs: 500 });
  } catch {
    // painel desligado: ignora
  }
}
