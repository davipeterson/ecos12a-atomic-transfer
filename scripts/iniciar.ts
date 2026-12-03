// Sobe coordenador, os dois bancos e o painel, e faz o papel de supervisor:
// o painel pede para derrubar ou religar cada processo e o supervisor executa.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { setTimeout as dormir } from 'node:timers/promises';
import { DIRETORIO_DADOS, PORTAS } from '../src/compartilhado/config.js';
import type { NomeProcesso } from '../src/compartilhado/tipos.js';
import { criarPainel } from '../src/painel/servidor.js';

const COMANDOS: Record<NomeProcesso, string[]> = {
  coordenador: ['src/coordenador.ts'],
  bancoA: ['src/banco.ts', 'A'],
  bancoB: ['src/banco.ts', 'B'],
};

const emUso = (porta: number) =>
  new Promise<boolean>((resolve) => {
    const s = createConnection(porta, '127.0.0.1');
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

// Encerra processos esquecidos de uma execucao anterior que ainda seguram a porta.
async function liberar(porta: number): Promise<void> {
  if (!(await emUso(porta))) return;
  try {
    const pids = execFileSync('lsof', ['-ti', `tcp:${porta}`, '-sTCP:LISTEN']).toString();
    for (const pid of pids.split('\n').filter(Boolean)) process.kill(Number(pid), 'SIGKILL');
  } catch {
    // lsof ausente ou ninguem escutando
  }
  await dormir(300);
  if (await emUso(porta)) throw new Error(`porta ${porta} ocupada por outro programa`);
}

const filhos = new Map<NomeProcesso, ChildProcess>();
function avisar(tipo: 'PROCESSO_DERRUBADO' | 'PROCESSO_RELIGADO', alvo: NomeProcesso): void {
  painel.publicar({ tipo, alvo, ts: Date.now(), processo: 'supervisor' });
}

function ligar(alvo: NomeProcesso): void {
  const filho = spawn(process.execPath, ['--import', 'tsx', ...COMANDOS[alvo]], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  filhos.set(alvo, filho);
  // saiu por kill, por falha injetada ou por erro: o painel precisa saber
  filho.once('exit', () => {
    if (filhos.get(alvo) !== filho) return;
    filhos.delete(alvo);
    avisar('PROCESSO_DERRUBADO', alvo);
  });
}

function derrubar(alvo: NomeProcesso): void {
  filhos.get(alvo)?.kill('SIGKILL');
}

async function religar(alvo: NomeProcesso): Promise<void> {
  const atual = filhos.get(alvo);
  if (atual && (await emUso(PORTAS[alvo]))) return;
  // a porta fecha um pouco antes do evento 'exit': espera a saida terminar
  if (atual && atual.exitCode === null && atual.signalCode === null) await once(atual, 'exit');
  if (filhos.has(alvo)) return;
  ligar(alvo);
  avisar('PROCESSO_RELIGADO', alvo);
}

if (process.argv.includes('--limpar')) rmSync(DIRETORIO_DADOS, { recursive: true, force: true });
await Promise.all(Object.values(PORTAS).map(liberar));
const painel = await criarPainel(PORTAS.painel, { derrubar, religar });
(Object.keys(COMANDOS) as NomeProcesso[]).forEach(ligar);
console.log(`painel: http://localhost:${PORTAS.painel}`);

async function encerrar(): Promise<void> {
  filhos.forEach((f) => f.kill('SIGKILL'));
  await painel.fechar();
  process.exit(0);
}
process.on('SIGINT', () => void encerrar());
process.on('SIGTERM', () => void encerrar());
