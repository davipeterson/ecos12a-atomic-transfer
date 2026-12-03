import { randomBytes } from 'node:crypto';
import { setImmediate as proximoCiclo } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DIRETORIO_DADOS, PORTAS, REENVIO_MS, TIMEOUT_PREPARE_MS } from './compartilhado/config.js';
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
  type ContaRef,
  type Controle,
  type CorpoEvento,
  type Decisao,
  type EstadoCoordenador,
  type EstadoCoordenadorVisao,
  type IdBanco,
  type LogCoordenador,
  type Prepare,
  type RespostaPrepare,
  type TipoOperacao,
  type Transferencia,
  type Voto,
} from './compartilhado/tipos.js';

export interface OpcoesCoordenador {
  porta: number;
  arquivoLog: string;
  bancos: Record<IdBanco, number>;
  portaPainel: number | null;
  timeoutPrepareMs: number;
  reenvioMs: number;
}

interface Tx {
  txId: string;
  transferencia: Transferencia;
  estado: EstadoCoordenador;
  decisao?: Decisao;
  motivo?: string;
  publicada: boolean; // a decisao ja pode ser revelada aos bancos (fase 2 comecou)
  acks: Set<IdBanco>;
}

interface VotoBanco {
  banco: IdBanco;
  voto: Voto;
  motivo?: string;
}

function ehConta(x: unknown): x is ContaRef {
  if (typeof x !== 'object' || x === null) return false;
  const c = x as Record<string, unknown>;
  return (c['banco'] === 'A' || c['banco'] === 'B') && typeof c['conta'] === 'string';
}

function lerPedido(corpo: unknown): Transferencia | null {
  if (typeof corpo !== 'object' || corpo === null) return null;
  const p = corpo as Record<string, unknown>;
  const { origem, destino, valor } = p;
  if (!ehConta(origem) || !ehConta(destino)) return null;
  if (typeof valor !== 'number' || !Number.isFinite(valor)) return null;
  return { origem, destino, valor };
}

export class Coordenador {
  private readonly log: Log<LogCoordenador>;
  private readonly txs = new Map<string, Tx>();
  private readonly emEnvio = new Set<string>();
  private readonly controle: Controle = { atrasoMs: 0, falha: 'NENHUMA' };
  private temporizador: NodeJS.Timeout | undefined;
  private servidor: ServidorRpc | undefined;

  constructor(private readonly o: OpcoesCoordenador) {
    this.log = new Log<LogCoordenador>(o.arquivoLog);
  }

  private ev(corpo: CorpoEvento): void {
    void emitir('coordenador', corpo, this.o.portaPainel);
  }

  async iniciar(): Promise<number> {
    this.recuperar();
    this.servidor = await servir(this.o.porta, {
      'POST /transferir': ({ corpo }) => this.transferir(corpo),
      'GET /transacao': ({ parametro }) => this.consultarTransacao(parametro),
      'POST /consultar-decisao': ({ corpo }) => this.responderConsulta(corpo),
      'GET /estado': () => ({ corpo: this.visao() }),
    });
    this.temporizador = setInterval(() => this.retomar(), this.o.reenvioMs);
    this.retomar();
    this.ev({ tipo: 'PROCESSO_LIGADO' });
    return this.servidor.porta;
  }

  async fechar(): Promise<void> {
    clearInterval(this.temporizador);
    await this.servidor?.fechar();
  }

  // ---- Recuperacao: reconstroi o estado relendo o log -------------------------
  private recuperar(): void {
    for (const r of this.log.ler()) {
      if (r.estado === 'INICIADA' && r.transferencia) {
        const { txId, transferencia } = r;
        this.txs.set(txId, {
          txId,
          transferencia,
          estado: 'INICIADA',
          publicada: true,
          acks: new Set(),
        });
        continue;
      }
      const tx = this.txs.get(r.txId);
      if (!tx) continue;
      tx.estado = r.estado;
      if (r.estado === 'COMMIT' || r.estado === 'ABORT') tx.decisao = r.estado;
    }
    for (const tx of this.txs.values()) {
      // INICIADA sem decisao: caiu antes de decidir. Aborto presumido.
      if (tx.estado === 'INICIADA') this.decidir(tx, 'ABORT', 'COORDENADOR_CAIU_ANTES_DE_DECIDIR');
    }
    // Decisao gravada sem CONCLUIDA: o ciclo de reenvio entrega de novo (os bancos sao idempotentes).
    const pendentes = [...this.txs.values()].filter((tx) => tx.estado !== 'CONCLUIDA');
    if (pendentes.length > 0) {
      this.ev({ tipo: 'RECUPERACAO', pendentes: pendentes.map((tx) => tx.txId) });
    }
  }

  // ---- Fase 1: votacao ---------------------------------------------------
  private async transferir(corpo: unknown): Promise<RespostaHandler> {
    const transferencia = lerPedido(corpo);
    if (!transferencia) return { status: 400, corpo: { erro: 'PEDIDO_INVALIDO' } };
    if (transferencia.origem.banco === transferencia.destino.banco) {
      return { status: 400, corpo: { erro: 'BANCOS_IGUAIS' } };
    }

    const txId = `tx-${randomBytes(4).toString('hex')}`;
    const tx: Tx = { txId, transferencia, estado: 'INICIADA', publicada: false, acks: new Set() };
    // Grava ANTES de enviar qualquer PREPARE: se cair agora, a recuperacao sabe que a transacao existiu.
    this.log.gravar({ ts: Date.now(), txId, estado: 'INICIADA', transferencia });
    this.txs.set(txId, tx);
    this.ev({ tipo: 'TX_INICIADA', txId, transferencia });

    const votos = await Promise.all([
      this.preparar(txId, transferencia.origem, 'DEBITO', transferencia.valor),
      this.preparar(txId, transferencia.destino, 'CREDITO', transferencia.valor),
    ]);
    const contra = votos.find((v) => v.voto === 'NAO');
    const decisao: Decisao = contra ? 'ABORT' : 'COMMIT';
    const motivo = contra ? `BANCO_${contra.banco}: ${contra.motivo ?? 'RECUSADO'}` : undefined;

    this.decidir(tx, decisao, motivo);
    void this.fase2(txId).catch((e: unknown) => console.error('[coordenador] fase 2:', e));
    return { corpo: { txId, decisao, ...(motivo ? { motivo } : {}) } };
  }

  private async preparar(
    txId: string,
    ref: ContaRef,
    tipo: TipoOperacao,
    valor: number,
  ): Promise<VotoBanco> {
    this.ev({ tipo: 'PREPARE_ENVIADO', txId, banco: ref.banco });
    const mensagem: Prepare = { txId, conta: ref.conta, tipo, valor };
    let resposta: RespostaPrepare;
    try {
      const r = await chamar<RespostaPrepare>(this.o.bancos[ref.banco], ROTAS.prepare, {
        corpo: mensagem,
        timeoutMs: this.o.timeoutPrepareMs,
      });
      const voto = r.corpo?.voto;
      resposta =
        r.status === 200 && (voto === 'SIM' || voto === 'NAO')
          ? r.corpo
          : { voto: 'NAO', motivo: 'RESPOSTA_INVALIDA' };
    } catch {
      // sem resposta dentro do timeout: conta como NAO (o coordenador pode abortar sozinho)
      this.ev({ tipo: 'TIMEOUT', txId, banco: ref.banco });
      resposta = { voto: 'NAO', motivo: 'TIMEOUT' };
    }
    this.ev({
      tipo: 'VOTO_RECEBIDO',
      txId,
      banco: ref.banco,
      voto: resposta.voto,
      ...(resposta.motivo ? { motivo: resposta.motivo } : {}),
    });
    return { banco: ref.banco, ...resposta };
  }

  // Grava a decisao no log. Nada e enviado antes disso.
  private decidir(tx: Tx, decisao: Decisao, motivo?: string): void {
    this.log.gravar({ ts: Date.now(), txId: tx.txId, estado: decisao });
    tx.estado = decisao;
    tx.decisao = decisao;
    if (motivo) tx.motivo = motivo;
    this.ev({ tipo: 'DECISAO_GRAVADA', txId: tx.txId, decisao });
  }

  // ---- Fase 2: decisao -----------------------------------------------------
  private async fase2(txId: string): Promise<void> {
    await proximoCiclo(); // deixa a resposta ao cliente sair antes
    const tx = this.txs.get(txId);
    if (!tx) return;
    tx.publicada = true;
    await this.distribuir(txId);
  }

  private async distribuir(txId: string): Promise<void> {
    const tx = this.txs.get(txId);
    if (!tx?.decisao || this.emEnvio.has(txId)) return;
    this.emEnvio.add(txId);
    try {
      const rota = tx.decisao === 'COMMIT' ? ROTAS.commit : ROTAS.abort;
      for (const banco of [tx.transferencia.origem.banco, tx.transferencia.destino.banco]) {
        if (tx.acks.has(banco)) continue;
        try {
          const r = await chamar(this.o.bancos[banco], rota, {
            corpo: { txId },
            timeoutMs: this.o.timeoutPrepareMs,
          });
          if (r.status === 200) {
            tx.acks.add(banco);
            this.ev({ tipo: 'DECISAO_ENVIADA', txId, banco, decisao: tx.decisao });
          }
        } catch {
          // banco fora do ar: a decisao continua valendo e sera reenviada no proximo ciclo
        }
      }
      if (tx.acks.size === 2) {
        this.log.gravar({ ts: Date.now(), txId, estado: 'CONCLUIDA' });
        tx.estado = 'CONCLUIDA';
        this.ev({ tipo: 'TX_CONCLUIDA', txId, decisao: tx.decisao });
      }
    } finally {
      this.emEnvio.delete(txId);
    }
  }

  // Reenvia decisoes que ainda nao foram confirmadas por todos os bancos.
  private retomar(): void {
    for (const tx of this.txs.values()) {
      if (tx.decisao && tx.publicada && tx.estado !== 'CONCLUIDA') {
        void this.distribuir(tx.txId).catch((e: unknown) => console.error('[coordenador]', e));
      }
    }
  }

  // ---- Consultas -------------------------------------------------------------
  private responderConsulta(corpo: unknown): RespostaHandler {
    const txId = (corpo as { txId?: unknown } | undefined)?.txId;
    if (typeof txId !== 'string') return { status: 400, corpo: { erro: 'PEDIDO_INVALIDO' } };
    const tx = this.txs.get(txId);
    // Aborto presumido: transacao que nunca registrei nao pode ter sido confirmada.
    if (!tx) return { corpo: { decisao: 'ABORT' } };
    if (tx.decisao && tx.publicada) return { corpo: { decisao: tx.decisao } };
    return { corpo: { decisao: 'DESCONHECIDA' } };
  }

  private consultarTransacao(txId: string): RespostaHandler {
    const tx = this.txs.get(txId);
    if (!tx) return { status: 404, corpo: { erro: 'TRANSACAO_INEXISTENTE' } };
    return {
      corpo: {
        txId,
        estado: tx.estado,
        ...(tx.decisao ? { decisao: tx.decisao } : {}),
        ...(tx.motivo ? { motivo: tx.motivo } : {}),
      },
    };
  }

  private visao(): EstadoCoordenadorVisao {
    const transacoes: Record<string, EstadoCoordenador> = {};
    for (const tx of this.txs.values()) transacoes[tx.txId] = tx.estado;
    return { controle: { ...this.controle }, transacoes };
  }
}

export function opcoesPadrao(parcial: Partial<OpcoesCoordenador> = {}): OpcoesCoordenador {
  return {
    porta: PORTAS.coordenador,
    arquivoLog: `${DIRETORIO_DADOS}/coordenador.log`,
    bancos: { A: PORTAS.bancoA, B: PORTAS.bancoB },
    portaPainel: PORTAS.painel,
    timeoutPrepareMs: TIMEOUT_PREPARE_MS,
    reenvioMs: REENVIO_MS,
    ...parcial,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const coordenador = new Coordenador(opcoesPadrao());
  coordenador
    .iniciar()
    .then((porta) => console.log(`[coordenador] ouvindo na porta ${porta}`))
    .catch((e: unknown) => {
      console.error('[coordenador] falha ao iniciar:', e);
      process.exit(1);
    });
}
