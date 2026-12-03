// Sobe coordenador e bancos como processos separados e serve o painel.
// O painel pode derrubar e religar cada processo para demonstrar as quedas.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { chamar, PASTA_DADOS, PORTAS } from './comum.js';

const PORTA_PAINEL = Number(process.env.PORT ?? 4010);
const ARQUIVOS = {
  coordenador: ['src/coordenador.ts'],
  A: ['src/banco.ts', 'A'],
  B: ['src/banco.ts', 'B'],
};
type Nome = keyof typeof ARQUIVOS;
const processos: Partial<Record<Nome, ChildProcess>> = {};

function ligar(nome: Nome): void {
  if (processos[nome]) return;
  const filho = spawn(process.execPath, ['--import', 'tsx', ...ARQUIVOS[nome]], {
    stdio: 'inherit',
  });
  processos[nome] = filho;
  filho.on('exit', () => delete processos[nome]); // caiu, foi derrubado ou falha injetada
}

async function derrubar(nome: Nome): Promise<void> {
  const filho = processos[nome];
  if (!filho) return;
  filho.kill('SIGKILL');
  await once(filho, 'exit');
}

// Estado de cada processo; null quando esta fora do ar.
async function estado(): Promise<object> {
  const ler = (porta: number) => chamar(porta, '/estado').catch(() => null);
  return {
    coordenador: await ler(PORTAS.coordenador),
    A: await ler(PORTAS.A),
    B: await ler(PORTAS.B),
  };
}

async function responder(url: string, corpo: string): Promise<unknown> {
  const [, acao, nome] = url.split('/');
  if (acao === 'estado') return estado();
  if (acao === 'transferir' || acao === 'falha') {
    return chamar(PORTAS.coordenador, `/${acao}`, JSON.parse(corpo)).catch(() => ({
      erro: 'o coordenador caiu ou esta fora do ar',
    }));
  }
  if (nome !== 'coordenador' && nome !== 'A' && nome !== 'B') throw new Error('processo invalido');
  if (acao === 'derrubar') return derrubar(nome);
  if (acao === 'religar') return ligar(nome);
  throw new Error('rota inexistente');
}

if (process.argv.includes('--limpar')) rmSync(PASTA_DADOS, { recursive: true, force: true });
(Object.keys(ARQUIVOS) as Nome[]).forEach(ligar);

createServer(async (req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(readFileSync('src/painel.html'));
    return;
  }
  let corpo = '';
  for await (const pedaco of req) corpo += pedaco;
  try {
    const resultado = await responder(req.url ?? '', corpo || '{}');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(resultado ?? {}));
  } catch (erro) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ erro: String(erro) }));
  }
}).listen(PORTA_PAINEL);
console.log(`painel: http://localhost:${PORTA_PAINEL}`);

// Ctrl+C derruba tudo junto.
process.on('SIGINT', () => process.exit());
process.on('SIGTERM', () => process.exit());
process.on('exit', () => Object.values(processos).forEach((filho) => filho.kill('SIGKILL')));
