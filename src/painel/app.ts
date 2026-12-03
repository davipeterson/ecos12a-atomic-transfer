import {
  ROTAS,
  type ContaVisao,
  type CorpoEvento,
  type EventoPainel,
  type IdBanco,
  type NomeProcesso,
  type PontoFalha,
  type Transferencia,
} from '../compartilhado/tipos.js';

const PROCESSOS: { nome: NomeProcesso; titulo: string; porta: number }[] = [
  { nome: 'coordenador', titulo: 'COORDENADOR', porta: 4000 },
  { nome: 'bancoA', titulo: 'BANCO A', porta: 4001 },
  { nome: 'bancoB', titulo: 'BANCO B', porta: 4002 },
];

interface Linha {
  transferencia?: Transferencia;
  estados: Partial<Record<NomeProcesso, string>>;
}

// Tudo o que a tela mostra vem dos eventos que os processos mandam.
const noAr: Record<NomeProcesso, boolean> = { coordenador: false, bancoA: false, bancoB: false };
const contas: Record<IdBanco, ContaVisao[]> = { A: [], B: [] };
const linhas = new Map<string, Linha>();
const controle: { atrasoMs: number; falha: PontoFalha } = { atrasoMs: 0, falha: 'NENHUMA' };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const real = (centavos: number) =>
  (centavos / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const rotulo = (t: Transferencia) =>
  `banco ${t.origem.banco} → banco ${t.destino.banco} · ${real(t.valor)}`;
const hora = (ts: number) =>
  new Date(ts).toLocaleTimeString('pt-BR', { hour12: false }) +
  '.' +
  String(ts % 1000).padStart(3, '0');

function atualizar(e: EventoPainel): void {
  const processo = e.processo as NomeProcesso;
  if ('txId' in e) {
    const linha = linhas.get(e.txId) ?? { estados: {} };
    linhas.set(e.txId, linha);
    if (e.tipo === 'TX_INICIADA') linha.transferencia = e.transferencia;
    const estado: Partial<Record<CorpoEvento['tipo'], string>> = {
      TX_INICIADA: 'INICIADA',
      DECISAO_GRAVADA: 'decisao' in e ? e.decisao : '',
      TX_CONCLUIDA: 'CONCLUIDA',
      PRONTO_GRAVADO: 'PRONTO',
      VOTO_NAO: 'NAO',
      APLICADO: 'COMMIT',
      DESFEITO: 'ABORT',
      BLOQUEADO: 'BLOQUEADO',
    };
    const novo = estado[e.tipo];
    if (novo) linha.estados[processo] = novo;
  }
  if (e.tipo === 'PROCESSO_LIGADO') noAr[processo] = true;
  if (e.tipo === 'PROCESSO_DERRUBADO') noAr[e.alvo] = false;
  if (e.tipo === 'SALDOS') contas[processo === 'bancoA' ? 'A' : 'B'] = e.contas;
  // o coordenador volta sem atraso nem falha programada
  if (e.tipo === 'FALHA_INJETADA' || (e.tipo === 'PROCESSO_LIGADO' && processo === 'coordenador')) {
    controle.atrasoMs = 0;
    controle.falha = 'NENHUMA';
  }
}

function descrever(e: CorpoEvento): string {
  switch (e.tipo) {
    case 'PROCESSO_LIGADO':
      return 'ligou';
    case 'PROCESSO_DERRUBADO':
      return `${e.alvo} caiu`;
    case 'PROCESSO_RELIGADO':
      return `religando ${e.alvo}`;
    case 'RECUPERACAO':
      return `releu o log; pendentes: ${e.pendentes.join(', ')}`;
    case 'TX_INICIADA':
      return `${e.txId} INICIADA gravada no log: ${rotulo(e.transferencia)}`;
    case 'PREPARE_ENVIADO':
      return `${e.txId} PREPARE enviado ao banco ${e.banco}`;
    case 'VOTO_RECEBIDO':
      return `${e.txId} banco ${e.banco} votou ${e.voto}${e.motivo ? ` (${e.motivo})` : ''}`;
    case 'TIMEOUT':
      return `${e.txId} banco ${e.banco} sem resposta`;
    case 'DECISAO_GRAVADA':
      return `${e.txId} decisão ${e.decisao} gravada no log`;
    case 'DECISAO_ENVIADA':
      return `${e.txId} ${e.decisao} entregue ao banco ${e.banco}`;
    case 'TX_CONCLUIDA':
      return `${e.txId} CONCLUIDA`;
    case 'FALHA_INJETADA':
      return `FALHA INJETADA: caiu em ${e.ponto}`;
    case 'PRONTO_GRAVADO':
      return `${e.txId} PRONTO gravado; ${real(e.valor)} em jogo`;
    case 'VOTO_NAO':
      return `${e.txId} votou NAO: ${e.motivo}`;
    case 'APLICADO':
      return `${e.txId} COMMIT aplicado: ${e.operacao === 'DEBITO' ? '-' : '+'}${real(e.valor)}`;
    case 'DESFEITO':
      return `${e.txId} ABORT: reserva liberada`;
    case 'DUPLICADO_IGNORADO':
      return `${e.txId} mensagem repetida, ignorada`;
    case 'BLOQUEADO':
      return `${e.txId} bloqueado: votou SIM e não sabe a decisão`;
    case 'CONSULTANDO_DECISAO':
      return `${e.txId} perguntando a decisão ao coordenador`;
    case 'SALDOS':
      return '';
  }
}

function tabelaContas(lista: ContaVisao[]): string {
  const linhasHtml = lista.map(
    (c) =>
      `<tr><td class="num">${real(c.saldo)}</td><td class="num">${real(c.reservado)}</td><td class="num">${real(c.disponivel)}</td></tr>`,
  );
  return `<table><tr><th>Saldo</th><th>Reservado</th><th>Disponível</th></tr>${linhasHtml.join('')}</table>`;
}

function desenharProcessos(): void {
  $('processos').innerHTML = PROCESSOS.map(({ nome, titulo, porta }) => {
    const ligado = noAr[nome];
    const banco = nome === 'bancoA' ? 'A' : nome === 'bancoB' ? 'B' : undefined;
    const concluidas = [...linhas.values()].filter(
      (l) => l.estados.coordenador === 'CONCLUIDA',
    ).length;
    const conteudo = banco
      ? tabelaContas(contas[banco])
      : `Transações: ${linhas.size} · concluídas: ${concluidas}`;
    return `<article class="cartao ${ligado ? '' : 'fora'}">
      <div class="cabecalho"><h2>${titulo}</h2><span class="porta">:${porta}</span><span class="situacao">${ligado ? 'NO AR' : 'FORA DO AR'}</span></div>
      <div class="conteudo">${conteudo}</div>
      <div class="acoes">
        <button data-acao="derrubar" data-alvo="${nome}" ${ligado ? '' : 'disabled'}>DERRUBAR</button>
        <button data-acao="religar" data-alvo="${nome}" ${ligado ? 'disabled' : ''}>RELIGAR</button>
      </div>
    </article>`;
  }).join('');
}

function desenharTransacoes(): void {
  const celula = (estado?: string) =>
    estado ? `<span class="etapa ${estado}">${estado}</span>` : '—';
  const corpo = [...linhas]
    .reverse()
    .slice(0, 8)
    .map(
      ([txId, l]) =>
        `<tr><td>${txId}</td><td>${l.transferencia ? rotulo(l.transferencia) : ''}</td><td>${celula(l.estados.coordenador)}</td><td>${celula(l.estados.bancoA)}</td><td>${celula(l.estados.bancoB)}</td></tr>`,
    );
  $('transacoes').innerHTML =
    `<tr><th>Transação</th><th>Transferência</th><th>Coordenador</th><th>Banco A</th><th>Banco B</th></tr>${corpo.join('')}`;
}

function desenharControle(): void {
  const opcao = Array.from($<HTMLSelectElement>('falha').options).find(
    (o) => o.value === controle.falha,
  );
  $('controle-atual').textContent =
    `atraso: ${controle.atrasoMs} ms · derrubar: ${opcao?.textContent ?? ''}`;
}

function acrescentarEvento(e: EventoPainel): void {
  const texto = descrever(e);
  if (!texto) return;
  const li = document.createElement('li');
  li.innerHTML = `<span class="hora">${hora(e.ts)}</span><span class="${e.processo}">${e.processo}</span><span></span>`;
  (li.lastElementChild as HTMLElement).textContent = texto;
  const lista = $('eventos');
  lista.prepend(li);
  while (lista.children.length > 300) lista.lastElementChild?.remove();
}

let desenhoAgendado = false;
function desenhar(): void {
  if (desenhoAgendado) return;
  desenhoAgendado = true;
  requestAnimationFrame(() => {
    desenhoAgendado = false;
    desenharProcessos();
    desenharTransacoes();
    desenharControle();
  });
}

async function enviar(
  url: string,
  corpo: unknown,
): Promise<{ status: number; corpo: Record<string, unknown> }> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(corpo),
  });
  return { status: r.status, corpo: (await r.json()) as Record<string, unknown> };
}

document.addEventListener('click', (ev) => {
  const botao = (ev.target as HTMLElement).closest<HTMLButtonElement>('button[data-acao]');
  if (!botao) return;
  const rota = botao.dataset['acao'] === 'derrubar' ? ROTAS.derrubar : ROTAS.religar;
  void enviar(rota, { alvo: botao.dataset['alvo'] });
});

$('form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const valor = Math.round(
    Number($<HTMLInputElement>('valor').value.replace(/\./g, '').replace(',', '.')) * 100,
  );
  const resultado = $('resultado');
  if (!Number.isFinite(valor)) {
    resultado.textContent = 'valor inválido';
    return;
  }
  const [de, para] = $<HTMLSelectElement>('sentido').value === 'A' ? ['A', 'B'] : ['B', 'A'];
  resultado.textContent = 'enviando...';
  enviar(`/api/coordenador${ROTAS.transferir}`, {
    origem: { banco: de, conta: `${de}1` },
    destino: { banco: para, conta: `${para}1` },
    valor,
  })
    .then(({ status, corpo }) => {
      resultado.textContent =
        status === 200
          ? `${corpo['txId']}: ${corpo['decisao']}${corpo['motivo'] ? ` (${corpo['motivo']})` : ''}`
          : `recusada: ${corpo['erro']}`;
    })
    .catch(() => (resultado.textContent = 'sem resposta do coordenador'));
});

$('aplicar').addEventListener('click', () => {
  const atrasoMs = Number($<HTMLInputElement>('atraso').value) || 0;
  const falha = $<HTMLSelectElement>('falha').value as PontoFalha;
  void enviar(`/api/coordenador${ROTAS.controle}`, { atrasoMs, falha }).then(({ status }) => {
    if (status !== 200) return;
    controle.atrasoMs = atrasoMs;
    controle.falha = falha;
    desenhar();
  });
});

new EventSource('/eventos').onmessage = (m) => {
  const evento = JSON.parse(m.data as string) as EventoPainel;
  atualizar(evento);
  acrescentarEvento(evento);
  desenhar();
};
desenhar();
