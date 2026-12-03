export type ChavePorta = 'coordenador' | 'bancoA' | 'bancoB' | 'painel';

export const PORTAS: Record<ChavePorta, number> = {
  coordenador: 4000,
  bancoA: 4001,
  bancoB: 4002,
  painel: Number(process.env['PORT'] ?? 4010),
};

export const TIMEOUT_PREPARE_MS = 3000;
export const REENVIO_MS = 2000;
export const CONSULTA_MS = 2000;
export const ESPERA_ANTES_DE_CONSULTAR_MS = 3000;
export const DIRETORIO_DADOS = process.env['DADOS'] ?? 'dados';
