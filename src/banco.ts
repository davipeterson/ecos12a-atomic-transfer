// Banco participante do 2PC. Uso: banco.ts A  ou  banco.ts B
import { chamar, criarEventos, gravar, ler, PORTAS, servir, type Decisao } from './comum.js';

const id = process.argv[2] === 'B' ? 'B' : 'A';
const SALDO_INICIAL = id === 'A' ? 100000 : 80000; // centavos: R$ 1000,00 e R$ 800,00

type Tipo = 'DEBITO' | 'CREDITO';
type Estado = 'PRONTO' | Decisao;
type Transacao = { tipo: Tipo; valor: number; estado: Estado };
type Registro = { txId: string; estado: Estado; tipo?: Tipo; valor?: number };

let saldo = SALDO_INICIAL;
let reservado = 0; // separado por transacoes que votaram SIM e esperam a decisao
const transacoes = new Map<string, Transacao>();
const eventos = criarEventos();
const bloqueadas = new Set<string>(); // para avisar do bloqueio uma vez so

// Aplica um registro na memoria. Serve para o funcionamento normal e
// para a recuperacao, que so repete os registros do log em ordem.
function aplicar(r: Registro): void {
  if (r.estado === 'PRONTO') {
    const tx = { tipo: r.tipo ?? 'CREDITO', valor: r.valor ?? 0, estado: r.estado };
    transacoes.set(r.txId, tx);
    if (tx.tipo === 'DEBITO') reservado += tx.valor;
    return;
  }
  const tx = transacoes.get(r.txId);
  if (!tx) {
    // ABORT de uma transacao em que este banco nem votou
    transacoes.set(r.txId, { tipo: 'CREDITO', valor: 0, estado: r.estado });
    return;
  }
  if (tx.tipo === 'DEBITO') reservado -= tx.valor;
  if (r.estado === 'COMMIT') saldo += tx.tipo === 'DEBITO' ? -tx.valor : tx.valor;
  tx.estado = r.estado;
}

// Grava no log (com fsync) e so depois muda a memoria.
function registrar(r: Registro): void {
  gravar(`banco${id}`, r);
  aplicar(r);
}

// Fase 1. Nao ha nenhum await aqui: duas transferencias ao mesmo tempo
// nunca conferem o saldo antes de a outra reservar.
function prepare(corpo: Record<string, unknown>): object {
  const txId = String(corpo.txId);
  const tipo: Tipo = corpo.tipo === 'DEBITO' ? 'DEBITO' : 'CREDITO';
  const valor = Number(corpo.valor);

  const existente = transacoes.get(txId);
  if (existente) return { voto: existente.estado === 'ABORT' ? 'NAO' : 'SIM' }; // repetido

  if (tipo === 'DEBITO' && saldo - reservado < valor) {
    eventos.registrar(`${txId}: saldo insuficiente, votei NAO`);
    return { voto: 'NAO' };
  }
  registrar({ txId, estado: 'PRONTO', tipo, valor });
  eventos.registrar(`${txId}: PRONTO gravado no log, votei SIM`);
  return { voto: 'SIM' };
}

// Fase 2. Decisao repetida e ignorada (idempotencia).
function decidir(corpo: Record<string, unknown>): object {
  const txId = String(corpo.txId);
  const decisao: Decisao = corpo.decisao === 'COMMIT' ? 'COMMIT' : 'ABORT';
  const tx = transacoes.get(txId);
  if (tx && tx.estado !== 'PRONTO') return {};
  if (!tx && decisao === 'COMMIT') return {};
  registrar({ txId, estado: decisao });
  eventos.registrar(`${txId}: ${decisao} aplicado`);
  return {};
}

// Quem votou SIM nao pode decidir sozinho: pergunta ao coordenador ate ter
// a resposta. Se ele estiver fora do ar, o banco fica bloqueado esperando.
async function perguntarDecisoes(): Promise<void> {
  for (const [txId, tx] of transacoes) {
    if (tx.estado !== 'PRONTO') continue;
    try {
      const { decisao } = await chamar<{ decisao?: Decisao }>(
        PORTAS.coordenador,
        `/decisao/${txId}`,
      );
      if (decisao) decidir({ txId, decisao });
    } catch {
      if (!bloqueadas.has(txId))
        eventos.registrar(`${txId}: votei SIM, coordenador fora do ar, bloqueado`);
      bloqueadas.add(txId);
    }
  }
}

for (const r of ler<Registro>(`banco${id}`)) aplicar(r);
if (transacoes.size > 0) eventos.registrar(`religou e releu o log (${transacoes.size} transacoes)`);
setInterval(() => void perguntarDecisoes(), 3000);

servir(PORTAS[id], {
  'POST /prepare': prepare,
  'POST /decisao': decidir,
  'GET /estado': () => ({
    saldo,
    reservado,
    transacoes: Object.fromEntries([...transacoes].map(([txId, tx]) => [txId, tx.estado])),
    eventos: eventos.lista,
  }),
});
