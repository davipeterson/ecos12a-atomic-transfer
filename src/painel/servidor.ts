import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { PORTAS } from '../compartilhado/config.js';
import { chamar, ErroRpc } from '../compartilhado/rpc.js';
import { ROTAS, type EventoPainel, type NomeProcesso } from '../compartilhado/tipos.js';

export interface Supervisor {
  derrubar(alvo: NomeProcesso): void;
  religar(alvo: NomeProcesso): void;
}

export interface Painel {
  publicar(evento: EventoPainel): void;
  fechar(): Promise<void>;
}

const PASTA_PAINEL = dirname(fileURLToPath(import.meta.url));
const PASTA_SRC = resolve(PASTA_PAINEL, '..');
const PASTA_FONTES = resolve(PASTA_SRC, '..', 'node_modules', '@fontsource');
const TIPOS: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
};
const ALVOS: NomeProcesso[] = ['coordenador', 'bancoA', 'bancoB'];
const MAX_HISTORICO = 500;

function json(res: ServerResponse, status: number, corpo: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(corpo ?? {}));
}

async function lerCorpo(req: IncomingMessage): Promise<unknown> {
  const pedacos: Buffer[] = [];
  for await (const pedaco of req) pedacos.push(pedaco as Buffer);
  const texto = Buffer.concat(pedacos).toString('utf8');
  return texto ? JSON.parse(texto) : undefined;
}

// Le um arquivo de dentro de `base`; nunca sai dela (evita ../).
async function lerDentro(base: string, relativo: string): Promise<Buffer | undefined> {
  const alvo = resolve(base, relativo);
  if (!alvo.startsWith(base + sep)) return undefined;
  return readFile(alvo).catch(() => undefined);
}

// O navegador recebe os .ts do painel ja convertidos para JavaScript.
function paraJs(codigo: string): string {
  const compilerOptions = { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 };
  return ts.transpileModule(codigo, { compilerOptions }).outputText;
}

async function arquivoEstatico(
  caminho: string,
): Promise<{ tipo: string; dados: Buffer | string } | undefined> {
  const fixos: Record<string, string> = { '/': 'index.html', '/estilos.css': 'estilos.css' };
  const fixo = fixos[caminho];
  if (fixo) {
    const dados = await lerDentro(PASTA_PAINEL, fixo);
    return dados && { tipo: TIPOS[extname(fixo)] ?? '', dados };
  }
  if (caminho.startsWith('/js/') && caminho.endsWith('.js')) {
    const fonte = await lerDentro(PASTA_SRC, caminho.slice(4, -3) + '.ts');
    return fonte && { tipo: TIPOS['.js'] ?? '', dados: paraJs(fonte.toString('utf8')) };
  }
  if (caminho.startsWith('/fontes/')) {
    const [pacote, arquivo] = caminho.slice(8).split('/');
    const dados =
      pacote && arquivo && (await lerDentro(resolve(PASTA_FONTES, pacote, 'files'), arquivo));
    return dados ? { tipo: TIPOS['.woff2'] ?? '', dados } : undefined;
  }
  return undefined;
}

export function criarPainel(porta: number, supervisor?: Supervisor): Promise<Painel> {
  const historico: EventoPainel[] = [];
  const ouvintes = new Set<ServerResponse>();

  function publicar(evento: EventoPainel): void {
    historico.push(evento);
    if (historico.length > MAX_HISTORICO) historico.shift();
    for (const res of ouvintes) res.write(`data: ${JSON.stringify(evento)}\n\n`);
  }

  // Quem abre a pagina recebe o historico e depois os eventos novos (SSE).
  function abrirStream(res: ServerResponse): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    for (const evento of historico) res.write(`data: ${JSON.stringify(evento)}\n\n`);
    ouvintes.add(res);
    res.on('close', () => ouvintes.delete(res));
  }

  // O navegador fala so com o painel; o painel repassa ao coordenador e aos bancos.
  async function repassar(
    req: IncomingMessage,
    res: ServerResponse,
    caminho: string,
  ): Promise<void> {
    const [, , alvo = '', ...resto] = caminho.split('/');
    const portas: Record<string, number> = {
      coordenador: PORTAS.coordenador,
      bancoA: PORTAS.bancoA,
      bancoB: PORTAS.bancoB,
    };
    const portaAlvo = portas[alvo];
    if (!portaAlvo) return json(res, 404, { erro: 'ALVO_INEXISTENTE' });
    try {
      const corpo = req.method === 'POST' ? await lerCorpo(req) : undefined;
      const r = await chamar(portaAlvo, '/' + resto.join('/'), {
        metodo: req.method === 'POST' ? 'POST' : 'GET',
        corpo: req.method === 'POST' ? (corpo ?? {}) : undefined,
        timeoutMs: 15000,
      });
      json(res, r.status, r.corpo);
    } catch (e) {
      if (!(e instanceof ErroRpc)) throw e;
      json(res, 502, { erro: 'PROCESSO_FORA_DO_AR' });
    }
  }

  async function comandar(
    req: IncomingMessage,
    res: ServerResponse,
    derrubar: boolean,
  ): Promise<void> {
    const alvo = ((await lerCorpo(req)) as { alvo?: NomeProcesso } | undefined)?.alvo;
    if (!supervisor) return json(res, 501, { erro: 'SEM_SUPERVISOR' });
    if (!alvo || !ALVOS.includes(alvo)) return json(res, 400, { erro: 'ALVO_INVALIDO' });
    if (derrubar) supervisor.derrubar(alvo);
    else supervisor.religar(alvo);
    json(res, 200, {});
  }

  async function tratar(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const caminho = new URL(req.url ?? '/', 'http://local').pathname;
    try {
      if (req.method === 'GET' && caminho === '/eventos') return abrirStream(res);
      if (req.method === 'POST' && caminho === ROTAS.evento) {
        publicar((await lerCorpo(req)) as EventoPainel);
        return json(res, 200, {});
      }
      if (req.method === 'POST' && caminho === ROTAS.derrubar)
        return await comandar(req, res, true);
      if (req.method === 'POST' && caminho === ROTAS.religar)
        return await comandar(req, res, false);
      if (caminho.startsWith('/api/')) return await repassar(req, res, caminho);
      const arquivo = req.method === 'GET' ? await arquivoEstatico(caminho) : undefined;
      if (!arquivo) return json(res, 404, { erro: 'NAO_ENCONTRADO' });
      res.writeHead(200, { 'content-type': arquivo.tipo });
      res.end(arquivo.dados);
    } catch (e) {
      json(res, 500, { erro: e instanceof Error ? e.message : String(e) });
    }
  }

  const servidor = createServer((req, res) => void tratar(req, res));
  // comentario SSE de tempos em tempos: evita que proxies fechem a conexao parada
  const batida = setInterval(() => ouvintes.forEach((res) => res.write(': ok\n\n')), 15000);
  return new Promise((ok, falhou) => {
    servidor.once('error', falhou);
    servidor.listen(porta, () =>
      ok({
        publicar,
        fechar: () =>
          new Promise<void>((fim) => {
            clearInterval(batida);
            servidor.close(() => fim());
            servidor.closeAllConnections();
          }),
      }),
    );
  });
}
