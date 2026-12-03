// Contrato do sistema: mensagens, estados, logs, eventos do painel e rotas.
// Valores monetarios sao inteiros em centavos.

export type IdBanco = 'A' | 'B';
export type NomeProcesso = 'coordenador' | 'bancoA' | 'bancoB';
export type TipoOperacao = 'DEBITO' | 'CREDITO';
export type Voto = 'SIM' | 'NAO';
export type Decisao = 'COMMIT' | 'ABORT';

export interface ContaRef {
  banco: IdBanco;
  conta: string;
}

export interface Transferencia {
  origem: ContaRef;
  destino: ContaRef;
  valor: number;
}

// Cliente -> coordenador
// POST /transferir responde quando a decisao esta gravada; se o coordenador
// cair antes, a conexao falha e o cliente consulta GET /transacao/:txId.
export type PedidoTransferir = Transferencia;
export interface RespostaTransferir {
  txId: string;
  decisao: Decisao;
  motivo?: string;
}

// Coordenador <-> bancos (JSON sobre HTTP)
export interface Prepare {
  txId: string;
  conta: string;
  tipo: TipoOperacao;
  valor: number;
}
export interface RespostaPrepare {
  voto: Voto;
  motivo?: string;
}
export interface MensagemDecisao {
  txId: string;
} // corpo de COMMIT e de ABORT
export interface ConsultarDecisao {
  txId: string;
}
export interface RespostaConsulta {
  decisao: Decisao | 'DESCONHECIDA';
}

// Estados por transacao
export type EstadoBanco = 'PRONTO' | 'COMMIT' | 'ABORT';
export type EstadoCoordenador = 'INICIADA' | 'COMMIT' | 'ABORT' | 'CONCLUIDA';

// Registros de log (uma linha JSON por registro, em dados/<proc>.log)
export interface LogCoordenador {
  ts: number;
  txId: string;
  estado: EstadoCoordenador;
  transferencia?: Transferencia; // presente em INICIADA
}
export type LogBanco =
  | { ts: number; txId: string; estado: 'PRONTO'; conta: string; tipo: TipoOperacao; valor: number }
  | { ts: number; txId: string; estado: 'COMMIT' | 'ABORT' };

// Controle de demonstracao (POST /controle no coordenador)
export type PontoFalha =
  | 'NENHUMA'
  | 'ANTES_DECISAO' // cai com INICIADA e sem decisao no log
  | 'APOS_DECISAO' // cai com a decisao gravada e nada enviado
  | 'APOS_PRIMEIRO_ENVIO'; // cai depois de enviar a decisao a um banco so
export interface Controle {
  atrasoMs: number; // pausa entre a fase 1 e a gravacao da decisao
  falha: PontoFalha; // derruba o processo uma vez e volta para NENHUMA
}

// Visoes de estado (GET /estado)
export interface ContaVisao {
  conta: string;
  saldo: number;
  reservado: number;
  disponivel: number; // saldo - reservado
}
export interface EstadoBancoVisao {
  banco: IdBanco;
  contas: ContaVisao[];
  transacoes: Record<string, EstadoBanco>;
}
export interface EstadoCoordenadorVisao {
  controle: Controle;
  transacoes: Record<string, EstadoCoordenador>;
}

// Eventos para o painel (POST painel /evento)
// Cada processo envia sem esperar resposta; o painel so observa.
export type Processo = NomeProcesso | 'supervisor';

export type CorpoEvento =
  | { tipo: 'PROCESSO_LIGADO' }
  | { tipo: 'PROCESSO_DERRUBADO'; alvo: NomeProcesso }
  | { tipo: 'PROCESSO_RELIGADO'; alvo: NomeProcesso }
  | { tipo: 'RECUPERACAO'; pendentes: string[] }
  | { tipo: 'TX_INICIADA'; txId: string; transferencia: Transferencia }
  | { tipo: 'PREPARE_ENVIADO'; txId: string; banco: IdBanco }
  | { tipo: 'VOTO_RECEBIDO'; txId: string; banco: IdBanco; voto: Voto; motivo?: string }
  | { tipo: 'TIMEOUT'; txId: string; banco: IdBanco }
  | { tipo: 'DECISAO_GRAVADA'; txId: string; decisao: Decisao }
  | { tipo: 'DECISAO_ENVIADA'; txId: string; banco: IdBanco; decisao: Decisao }
  | { tipo: 'TX_CONCLUIDA'; txId: string; decisao: Decisao }
  | { tipo: 'FALHA_INJETADA'; ponto: PontoFalha }
  | { tipo: 'PRONTO_GRAVADO'; txId: string; conta: string; valor: number }
  | { tipo: 'VOTO_NAO'; txId: string; motivo: string }
  | { tipo: 'APLICADO'; txId: string; conta: string; operacao: TipoOperacao; valor: number }
  | { tipo: 'DESFEITO'; txId: string }
  | { tipo: 'DUPLICADO_IGNORADO'; txId: string }
  | { tipo: 'BLOQUEADO'; txId: string } // PRONTO sem decisao
  | { tipo: 'CONSULTANDO_DECISAO'; txId: string }
  | { tipo: 'SALDOS'; contas: ContaVisao[] };

export type EventoPainel = CorpoEvento & { ts: number; processo: Processo };

// Rotas
export const ROTAS = {
  transferir: '/transferir', // coordenador
  transacao: '/transacao', // coordenador: GET /transacao/:txId
  controle: '/controle', // coordenador
  prepare: '/prepare', // bancos
  commit: '/commit', // bancos
  abort: '/abort', // bancos
  consultarDecisao: '/consultar-decisao', // coordenador
  estado: '/estado', // coordenador e bancos
  evento: '/evento', // painel
  derrubar: '/supervisor/derrubar', // painel: POST {alvo}
  religar: '/supervisor/religar', // painel: POST {alvo}
} as const;
