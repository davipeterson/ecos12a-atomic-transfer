import { pathToFileURL } from 'node:url';
import { DIRETORIO_DADOS, PORTAS } from './compartilhado/config.js';
import { Log } from './compartilhado/log.js';
import { emitir, servir, type RespostaHandler, type ServidorRpc } from './compartilhado/rpc.js';
import type {
  ContaVisao,
  CorpoEvento,
  Decisao,
  EstadoBanco,
  EstadoBancoVisao,
  IdBanco,
  LogBanco,
  NomeProcesso,
  Prepare,
  TipoOperacao,
} from './compartilhado/tipos.js';

export interface OpcoesBanco {
  id: IdBanco;
  porta: number;
  arquivoLog: string;
  portaPainel: number | null;
  contasIniciais: Record<string, number>; // saldos em centavos
}

interface Operacao {
  conta: string;
  tipo: TipoOperacao;
  valor: number;
}

interface Tx {
  estado: EstadoBanco;
  op: Operacao | undefined;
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

  constructor(private readonly o: OpcoesBanco) {
    this.log = new Log<LogBanco>(o.arquivoLog);
    this.saldos = new Map(Object.entries(o.contasIniciais));
  }

  private ev(corpo: CorpoEvento): void {
    const processo: NomeProcesso = `banco${this.o.id}`;
    void emitir(processo, corpo, this.o.portaPainel);
  }

  async iniciar(): Promise<number> {
    this.servidor = await servir(this.o.porta, {
      'POST /prepare': ({ corpo }) => this.prepare(corpo),
      'POST /commit': ({ corpo }) => this.decidir(corpo, 'COMMIT'),
      'POST /abort': ({ corpo }) => this.decidir(corpo, 'ABORT'),
      'GET /estado': () => ({ corpo: this.visao() }),
    });
    this.ev({ tipo: 'PROCESSO_LIGADO' });
    this.ev({ tipo: 'SALDOS', contas: this.contas() });
    return this.servidor.porta;
  }

  async fechar(): Promise<void> {
    await this.servidor?.fechar();
  }

  private disponivel(conta: string): number {
    return (this.saldos.get(conta) ?? 0) - (this.reservas.get(conta) ?? 0);
  }

  // Sem await daqui ate o fim: duas transferencias na mesma conta nunca se intercalam.
  private prepare(corpo: unknown): RespostaHandler {
    const p = lerPrepare(corpo);
    if (!p) return { status: 400, corpo: { erro: 'PEDIDO_INVALIDO' } };

    const motivo = this.motivoDeRecusa(p);
    if (motivo) {
      this.ev({ tipo: 'VOTO_NAO', txId: p.txId, motivo });
      return { corpo: { voto: 'NAO', motivo } };
    }

    // grava antes de votar SIM: o SIM e uma promessa que sobrevive a queda
    const op: Operacao = { conta: p.conta, tipo: p.tipo, valor: p.valor };
    this.log.gravar({ ts: Date.now(), txId: p.txId, estado: 'PRONTO', ...op });
    this.txs.set(p.txId, { estado: 'PRONTO', op });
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
    const tx = typeof txId === 'string' ? this.txs.get(txId) : undefined;
    if (typeof txId !== 'string' || !tx?.op || tx.estado !== 'PRONTO') {
      return { status: 404, corpo: { erro: 'TRANSACAO_NAO_PREPARADA' } };
    }
    const { op } = tx;
    this.log.gravar({ ts: Date.now(), txId, estado: decisao }); // grava antes de mexer no saldo
    this.concluir(tx, op, decisao);
    this.ev(
      decisao === 'COMMIT'
        ? { tipo: 'APLICADO', txId, conta: op.conta, operacao: op.tipo, valor: op.valor }
        : { tipo: 'DESFEITO', txId },
    );
    this.ev({ tipo: 'SALDOS', contas: this.contas() });
    return { corpo: {} };
  }

  // Libera a reserva e, no COMMIT, aplica o valor ao saldo.
  private concluir(tx: Tx, op: Operacao, decisao: Decisao): void {
    tx.estado = decisao;
    if (op.tipo === 'DEBITO') {
      this.reservas.set(op.conta, (this.reservas.get(op.conta) ?? 0) - op.valor);
      if (decisao === 'COMMIT')
        this.saldos.set(op.conta, (this.saldos.get(op.conta) ?? 0) - op.valor);
    } else if (decisao === 'COMMIT') {
      this.saldos.set(op.conta, (this.saldos.get(op.conta) ?? 0) + op.valor);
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
