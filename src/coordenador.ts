// Coordenador do commit em duas fases (2PC).
import { randomUUID } from 'node:crypto';
import { chamar, criarEventos, gravar, ler, PORTAS, servir, type Decisao } from './comum.js';

type Banco = 'A' | 'B';
type Estado = 'INICIADA' | Decisao | 'CONCLUIDA';
type Transacao = {
  txId: string;
  de: Banco;
  para: Banco;
  valor: number;
  estado: Estado;
  decisao?: Decisao;
};

// Onde derrubar o coordenador, para demonstrar as quedas.
type Falha = 'NENHUMA' | 'ANTES_DA_DECISAO' | 'DEPOIS_DA_DECISAO';

const transacoes = new Map<string, Transacao>();
const eventos = criarEventos();
let falha: Falha = 'NENHUMA';

// Toda mudanca de estado vai primeiro para o log, depois para a memoria.
function mudarEstado(tx: Transacao, estado: Estado): void {
  const decisao = estado === 'COMMIT' || estado === 'ABORT' ? estado : tx.decisao;
  gravar('coordenador', { ...tx, estado, decisao });
  Object.assign(tx, { estado, decisao });
  transacoes.set(tx.txId, tx);
}

function cairSe(ponto: Falha): void {
  if (falha === ponto) {
    console.log(`falha injetada: ${ponto}`);
    process.exit(1);
  }
}

// Fase 1: pede o voto de um banco. Erro ou demora de mais de 3 s conta como NAO.
async function pedirVoto(tx: Transacao, banco: Banco): Promise<boolean> {
  const tipo = banco === tx.de ? 'DEBITO' : 'CREDITO';
  try {
    const { voto } = await chamar<{ voto: string }>(PORTAS[banco], '/prepare', {
      txId: tx.txId,
      tipo,
      valor: tx.valor,
    });
    eventos.registrar(`${tx.txId}: banco ${banco} votou ${voto}`);
    return voto === 'SIM';
  } catch {
    eventos.registrar(`${tx.txId}: banco ${banco} nao respondeu (conta como NAO)`);
    return false;
  }
}

// Fase 2: avisa os dois bancos. Se os dois confirmarem, a transacao termina.
// Se algum estiver fora do ar, o reenvio periodico tenta de novo.
async function enviarDecisao(tx: Transacao): Promise<void> {
  const confirmacoes = await Promise.all(
    [tx.de, tx.para].map((banco) =>
      chamar(PORTAS[banco], '/decisao', { txId: tx.txId, decisao: tx.decisao }).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (confirmacoes.every(Boolean) && tx.estado !== 'CONCLUIDA') {
    mudarEstado(tx, 'CONCLUIDA');
    eventos.registrar(`${tx.txId}: os dois bancos confirmaram, CONCLUIDA`);
  }
}

async function transferir(corpo: Record<string, unknown>): Promise<object> {
  const de = corpo.de === 'B' ? 'B' : 'A';
  const valor = Number(corpo.valor);
  if (!Number.isInteger(valor) || valor <= 0) throw new Error('valor invalido');

  const tx: Transacao = {
    txId: randomUUID().slice(0, 8),
    de,
    para: de === 'A' ? 'B' : 'A',
    valor,
    estado: 'INICIADA',
  };
  mudarEstado(tx, 'INICIADA');
  eventos.registrar(`${tx.txId}: banco ${tx.de} -> banco ${tx.para}, ${valor} centavos`);

  const votos = await Promise.all([pedirVoto(tx, tx.de), pedirVoto(tx, tx.para)]);
  cairSe('ANTES_DA_DECISAO');

  const decisao: Decisao = votos.every(Boolean) ? 'COMMIT' : 'ABORT';
  mudarEstado(tx, decisao);
  eventos.registrar(`${tx.txId}: decisao ${decisao} gravada no log`);
  cairSe('DEPOIS_DA_DECISAO');

  await enviarDecisao(tx);
  return { txId: tx.txId, decisao };
}

// Recuperacao: rele o log e fica com o ultimo estado de cada transacao.
// Quem parou em INICIADA nunca teve decisao: aborto presumido.
function recuperar(): void {
  for (const tx of ler<Transacao>('coordenador')) transacoes.set(tx.txId, tx);
  for (const tx of transacoes.values()) {
    if (tx.estado === 'INICIADA') {
      mudarEstado(tx, 'ABORT');
      eventos.registrar(`${tx.txId}: sem decisao no log, aborto presumido`);
    } else if (tx.estado !== 'CONCLUIDA') {
      eventos.registrar(`${tx.txId}: decisao ${tx.decisao} estava no log, reenviando`);
    }
  }
  if (transacoes.size > 0)
    eventos.registrar(`religou e releu o log (${transacoes.size} transacoes)`);
}

recuperar();

// A cada 2 s reenvia as decisoes que algum banco ainda nao confirmou.
setInterval(() => {
  for (const tx of transacoes.values()) {
    if (tx.estado === 'COMMIT' || tx.estado === 'ABORT') void enviarDecisao(tx);
  }
}, 2000);

servir(PORTAS.coordenador, {
  'POST /transferir': transferir,
  // Um banco que votou SIM e ficou sem a decisao pergunta aqui. Enquanto
  // a votacao nao acabou nao ha decisao; transacao desconhecida e ABORT.
  'GET /decisao': (_corpo, txId) => {
    const tx = transacoes.get(txId);
    return { decisao: tx ? tx.decisao : 'ABORT' };
  },
  'POST /falha': (corpo) => {
    falha = corpo.ponto as Falha;
    return { falha };
  },
  'GET /estado': () => ({ falha, transacoes: [...transacoes.values()], eventos: eventos.lista }),
});
