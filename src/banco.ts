import { pathToFileURL } from 'node:url';
import {
  CONSULTA_MS,
  DIRETORIO_DADOS,
  ESPERA_ANTES_DE_CONSULTAR_MS,
  PORTAS,
} from './compartilhado/config.js';
import { Log } from './compartilhado/log.js';
import {
  chamar,
  emitir,
  servir,
  type RespostaHandler,
  type ServidorRpc,
} from './compartilhado/rpc.js';
import {
  ROTAS,
  type ContaVisao,
  type CorpoEvento,
  type Decisao,
  type EstadoBanco,
  type EstadoBancoVisao,
  type IdBanco,
  type LogBanco,
  type NomeProcesso,
  type Prepare,
  type RespostaConsulta,
  type TipoOperacao,
} from './compartilhado/tipos.js';

export interface OpcoesBanco {
  id: IdBanco;
  porta: number;
  arquivoLog: string;
  portaPainel: number | null;
  contasIniciais: Record<string, number>; // saldos em centavos
  portaCoordenador: number;
  consultaMs: number; // de quanto em quanto tempo pergunta a decisao
  esperaMs: number; // quanto espera a decisao chegar antes de comecar a perguntar
}

interface Operacao {
  conta: string;
  tipo: TipoOperacao;
  valor: number;
}

interface Tx {
  estado: EstadoBanco;
  op: Operacao | undefined; // vazio quando so recebi um ABORT
  desde: number;
  bloqueioAvisado: boolean;
}

function novaTx(op: Operacao | undefined, desde = Date.now()): Tx {
  return { estado: 'PRONTO', op, desde, bloqueioAvisado: false };
}

function lerPrepare(corpo: unknown): Prepare | null {
  const p = corpo as Partial<Prepare> | undefined;
  if (typeof p?.txId !== 'string' || typeof p.conta !== 'string' || typeof p.valor !== 'number') {
    return null;
  }
  if (p.tipo !== 'DEBITO' && p.tipo !== 'CREDITO') return null;
  return { txId: p.txId, conta: p.conta, tipo: p.tipo, valor: p.valor };
}

export class Banco {
  private readonly log: Log<LogBanco>;
  private readonly saldos: Map<string, number>;
  private readonly reservas = new Map<string, number>();
  private readonly txs = new Map<string, Tx>();
  private servidor: ServidorRpc | undefined;
  private temporizador: NodeJS.Timeout | undefined;
  private consultando = false;

  constructor(private readonly o: OpcoesBanco) {
    this.log = new Log<LogBanco>(o.arquivoLog);
    this.saldos = new Map(Object.entries(o.contasIniciais));
  }

  private ev(corpo: CorpoEvento): void {
    const processo: NomeProcesso = `banco${this.o.id}`;
    void emitir(processo, corpo, this.o.portaPainel);
  }

  async iniciar(): Promise<number> {
    this.reconstruir();
    this.servidor = await servir(this.o.porta, {
      'POST /prepare': ({ corpo }) => this.prepare(corpo),
      'POST /commit': ({ corpo }) => this.decidir(corpo, 'COMMIT'),
      'POST /abort': ({ corpo }) => this.decidir(corpo, 'ABORT'),
      'GET /estado': () => ({ corpo: this.visao() }),
    });
    this.temporizador = setInterval(() => void this.consultarPendentes(), this.o.consultaMs);
    this.ev({ tipo: 'PROCESSO_LIGADO' });
    this.ev({ tipo: 'SALDOS', contas: this.contas() });
    return this.servidor.porta;
  }

  async fechar(): Promise<void> {
    clearInterval(this.temporizador);
    await this.servidor?.fechar();
  }

  private disponivel(conta: string): number {
    return (this.saldos.get(conta) ?? 0) - (this.reservas.get(conta) ?? 0);
  }

  // Sem await daqui ate o fim: duas transferencias na mesma conta nunca se intercalam.
  private prepare(corpo: unknown): RespostaHandler {
    const p = lerPrepare(corpo);
    if (!p) return { status: 400, corpo: { erro: 'PEDIDO_INVALIDO' } };

    const existente = this.txs.get(p.txId);
    if (existente) {
      // PREPARE repetido: mesma resposta, sem reservar de novo
      this.ev({ tipo: 'DUPLICADO_IGNORADO', txId: p.txId });
      const voto =
        existente.estado === 'ABORT'
          ? { voto: 'NAO', motivo: 'TRANSACAO_ABORTADA' }
          : { voto: 'SIM' };
      return { corpo: voto };
    }

    const motivo = this.motivoDeRecusa(p);
    if (motivo) {
      this.ev({ tipo: 'VOTO_NAO', txId: p.txId, motivo });
      return { corpo: { voto: 'NAO', motivo } };
    }

    // grava antes de votar SIM: o SIM e uma promessa que sobrevive a queda
    const op: Operacao = { conta: p.conta, tipo: p.tipo, valor: p.valor };
    this.log.gravar({ ts: Date.now(), txId: p.txId, estado: 'PRONTO', ...op });
    this.txs.set(p.txId, novaTx(op));
    if (op.tipo === 'DEBITO') this.reservar(op);
    this.ev({ tipo: 'PRONTO_GRAVADO', txId: p.txId, conta: p.conta, valor: p.valor });
    this.ev({ tipo: 'SALDOS', contas: this.contas() });
    return { corpo: { voto: 'SIM' } };
  }

  private reservar(op: Operacao): void {
    this.reservas.set(op.conta, (this.reservas.get(op.conta) ?? 0) + op.valor);
  }

  private motivoDeRecusa(p: Prepare): string | undefined {
    if (!this.saldos.has(p.conta)) return 'CONTA_INEXISTENTE';
    if (!Number.isInteger(p.valor) || p.valor <= 0) return 'VALOR_INVALIDO';
    if (p.tipo === 'DEBITO' && this.disponivel(p.conta) < p.valor) return 'SALDO_INSUFICIENTE';
    return undefined;
  }

  private decidir(corpo: unknown, decisao: Decisao): RespostaHandler {
    const txId = (corpo as { txId?: unknown } | undefined)?.txId;
    if (typeof txId !== 'string') return { status: 400, corpo: { erro: 'PEDIDO_INVALIDO' } };

    const atual = this.txs.get(txId);
    if (atual?.estado === decisao) {
      // decisao repetida: ja foi aplicada, so confirma
      this.ev({ tipo: 'DUPLICADO_IGNORADO', txId });
      return { corpo: {} };
    }
    if (atual && atual.estado !== 'PRONTO')
      return { status: 409, corpo: { erro: 'DECISAO_CONFLITANTE' } };
    if (!atual && decisao === 'COMMIT')
      return { status: 404, corpo: { erro: 'TRANSACAO_NAO_PREPARADA' } };

    // ABORT sem PREPARE: registra mesmo assim, para recusar um PREPARE que chegue atrasado
    const tx = atual ?? novaTx(undefined);
    this.txs.set(txId, tx);
    this.log.gravar({ ts: Date.now(), txId, estado: decisao }); // grava antes de mexer no saldo
    this.concluir(tx, decisao);
    const { op } = tx;
    this.ev(
      decisao === 'COMMIT' && op
        ? { tipo: 'APLICADO', txId, conta: op.conta, operacao: op.tipo, valor: op.valor }
        : { tipo: 'DESFEITO', txId },
    );
    this.ev({ tipo: 'SALDOS', contas: this.contas() });
    return { corpo: {} };
  }

  // Libera a reserva e, no COMMIT, aplica o valor ao saldo.
  private concluir(tx: Tx, decisao: Decisao): void {
    tx.estado = decisao;
    const { op } = tx;
    if (!op) return;
    if (op.tipo === 'DEBITO') {
      this.reservas.set(op.conta, (this.reservas.get(op.conta) ?? 0) - op.valor);
    }
    if (decisao === 'COMMIT') {
      const variacao = op.tipo === 'DEBITO' ? -op.valor : op.valor;
      this.saldos.set(op.conta, (this.saldos.get(op.conta) ?? 0) + variacao);
    }
  }

  // Reconstroi reservas e saldos relendo o log. PRONTO sem decisao fica bloqueado.
  private reconstruir(): void {
    for (const r of this.log.ler()) {
      if (r.estado === 'PRONTO') {
        const op: Operacao = { conta: r.conta, tipo: r.tipo, valor: r.valor };
        this.txs.set(r.txId, novaTx(op, 0));
        if (op.tipo === 'DEBITO') this.reservar(op);
      } else {
        const tx = this.txs.get(r.txId) ?? novaTx(undefined, 0);
        this.txs.set(r.txId, tx);
        this.concluir(tx, r.estado);
      }
    }
    const pendentes = [...this.txs].filter(([, tx]) => tx.estado === 'PRONTO').map(([id]) => id);
    if (pendentes.length > 0) this.ev({ tipo: 'RECUPERACAO', pendentes });
  }

  // Quem votou SIM e nao recebeu a decisao pergunta ao coordenador, ate ele responder.
  private async consultarPendentes(): Promise<void> {
    if (this.consultando) return;
    this.consultando = true;
    try {
      for (const [txId, tx] of this.txs) {
        if (tx.estado !== 'PRONTO' || Date.now() - tx.desde < this.o.esperaMs) continue;
        this.ev({ tipo: 'CONSULTANDO_DECISAO', txId });
        const decisao = await this.perguntar(txId);
        if (decisao) {
          this.decidir({ txId }, decisao);
        } else if (!tx.bloqueioAvisado) {
          tx.bloqueioAvisado = true;
          this.ev({ tipo: 'BLOQUEADO', txId });
        }
      }
    } finally {
      this.consultando = false;
    }
  }

  private async perguntar(txId: string): Promise<Decisao | undefined> {
    try {
      const r = await chamar<RespostaConsulta>(this.o.portaCoordenador, ROTAS.consultarDecisao, {
        corpo: { txId },
        timeoutMs: 1000,
      });
      const decisao = r.corpo?.decisao;
      return decisao === 'COMMIT' || decisao === 'ABORT' ? decisao : undefined;
    } catch {
      return undefined; // coordenador fora do ar: continuo bloqueado
    }
  }

  private contas(): ContaVisao[] {
    return [...this.saldos].map(([conta, saldo]) => {
      const reservado = this.reservas.get(conta) ?? 0;
      return { conta, saldo, reservado, disponivel: saldo - reservado };
    });
  }

  private visao(): EstadoBancoVisao {
    const transacoes: Record<string, EstadoBanco> = {};
    for (const [txId, tx] of this.txs) transacoes[txId] = tx.estado;
    return { banco: this.o.id, contas: this.contas(), transacoes };
  }
}

const CONTAS_INICIAIS: Record<IdBanco, Record<string, number>> = {
  A: { A1: 100000 },
  B: { B1: 80000 },
};

export function opcoesPadrao(id: IdBanco, parcial: Partial<OpcoesBanco> = {}): OpcoesBanco {
  return {
    id,
    porta: PORTAS[`banco${id}`],
    arquivoLog: `${DIRETORIO_DADOS}/banco${id}.log`,
    portaPainel: PORTAS.painel,
    contasIniciais: CONTAS_INICIAIS[id],
    portaCoordenador: PORTAS.coordenador,
    consultaMs: CONSULTA_MS,
    esperaMs: ESPERA_ANTES_DE_CONSULTAR_MS,
    ...parcial,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const id = process.argv[2];
  if (id !== 'A' && id !== 'B') {
    console.error('uso: banco.ts A|B');
    process.exit(1);
  }
  new Banco(opcoesPadrao(id))
    .iniciar()
    .then((porta) => console.log(`[banco ${id}] ouvindo na porta ${porta}`))
    .catch((e: unknown) => {
      console.error(`[banco ${id}] falha ao iniciar:`, e);
      process.exit(1);
    });
}
