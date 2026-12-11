const express = require('express');
const cron = require('node-cron');
const { AsyncLocalStorage } = require('async_hooks');
const { montarComandos, chaveDaMensagem } = require('./comandos');

// Registro de erros por comando (para o /comandos mostrar ⚠️). Cada update do
// webhook e cada rotina automática roda com uma "chave" (o comando, "baixa",
// "cobranca"...); um console.error dentro dela grava UMA linha em bot_erros.
const contextoErro = new AsyncLocalStorage();
const consoleErrorOriginal = console.error.bind(console);
let errosGravando = 0;
// O endereço da API do Telegram leva o token ("/bot123:ABC/sendMessage"), e o
// node-fetch põe esse endereço na mensagem de erro. Tudo que vira texto de
// erro (log, bot_erros, chat) passa por aqui antes.
function semToken(texto) {
  let t = String(texto ?? '');
  const tk = process.env.TELEGRAM_TOKEN;
  if (tk) t = t.split(tk).join('<token>');
  return t.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>');
}
console.error = (...args) => {
  consoleErrorOriginal(...args.map(a => (a instanceof Error ? semToken(a.stack || a.message) : typeof a === 'string' ? semToken(a) : a)));
  const ctx = contextoErro.getStore();
  if (!ctx || !ctx.chave || ctx.registrado || errosGravando > 20) return;
  const texto = semToken(args.map(a => (a instanceof Error ? a.message : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch (e) { return String(a); } })())).join(' '));
  // Markdown recusado é refeito em texto puro: não é falha do comando.
  if (/^sendTelegram markdown falhou/.test(texto)) return;
  ctx.registrado = true;
  errosGravando++;
  contextoErro.run(null, () => callRpc('bot_erro_registrar', { p_token: BOT_SYNC_TOKEN, p_chave: ctx.chave, p_chat: ctx.chat ? String(ctx.chat) : null, p_erro: texto.slice(0, 500) }))
    .catch(() => {})
    .finally(() => { errosGravando--; });
};
function comChave(chave, fn) {
  return contextoErro.run({ chave }, fn);
}
const { Anthropic } = require('@anthropic-ai/sdk');

const app = express();
app.use(express.json());

// Token do bot vem SÓ de env var (nada hardcoded no repo — que é público).
// Sem a env, o servidor NÃO sobe: checagem no bloco main, no fim do arquivo.
const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN;
// Base da API do Telegram sobrescrevível por env (usado só em teste local para
// capturar as mensagens em vez de enviá-las de verdade); default = produção.
const TELEGRAM_API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const TELEGRAM_API = `${TELEGRAM_API_BASE}/bot${TELEGRAM_TOKEN}`;
// Dois grupos: VENDAS (só baixas -) e REPOSIÇÃO (só entradas +). IDs vêm de env
// vars do Render; os defaults são os grupos reais (não são segredo).
// `let`: se um dos dois virar supergrupo, o Telegram troca o número e o bot
// passa a usar o novo sozinho (aplicarGruposMigrados).
let VENDAS_CHAT_ID = String(process.env.VENDAS_CHAT_ID || '-4938589018');
let REPOSICAO_CHAT_ID = String(process.env.REPOSICAO_CHAT_ID || '-5332904723');
// Privado do Lucas: comandos de consulta também funcionam no DM dele.
const LUCAS_USER_ID = String(process.env.LUCAS_USER_ID || '5984124812');
// Dono: único que pode anular/desanular comissão (/anular, /desanular).
const ADMIN_USER_ID = String(process.env.ADMIN_USER_ID || '5984124812');
// Rodrigo: além do dono, pode corrigir uma venda com /atacado. Sem a env
// definida, só o dono — e a recusa mostra o id de quem tentou, que é como se
// descobre o número pra cadastrar (não tem outro jeito de pegar o id dele).
const ROD_USER_ID = String(process.env.ROD_USER_ID || '');

// Commit que está rodando (o Render injeta RENDER_GIT_COMMIT no deploy).
// Existe pra responder "que versão está no ar?" sem abrir o painel: um deploy
// velho faz comando novo simplesmente não existir, e isso é indistinguível de
// bug no código se não dá pra ver a versão.
const COMMIT = String(process.env.RENDER_GIT_COMMIT || 'desconhecido').slice(0, 7);

// Só pra diagnóstico: o que ESTA versão conhece. Se um comando não está aqui,
// ele também não está na cadeia de ifs do webhook (manter os dois em sincronia).
const COMANDOS = [
  '/start', '/ajuda', '/estoque', '/zerados', '/baixo', '/relatorio',
  '/semana', '/reposicao', '/comissao', '/despesas', '/dinheiro', '/geral',
      '/versao',
  '/chatid', '/setgrupopedidos',  '/apelido',
  '/atacado', '/desatacado', '/caixa', '/correção',
  '/setgrupofaturamento', '/faturamento', '/lembrete-teste',
  '/setgrupotraducao',
  '/setgrupoatualizacoes',
    '/fechamento', '/consignado', '/troca', '/sou', '/meuid', '/idgrupo',
  '/poddomes', '/poddomes_desfazer',  '/levar', '/tirar', '/setgrupoestoque2',   '/comandos',
  '/ativar', '/meia', '/setgrupoestoque',
];

// LIMPEZA de 05/12/2026: comandos tirados de vez a pedido do dono. A versão de
// antes está no GitHub (tag antes-limpeza-20261205). O bot responde que foi
// desligado, em vez de ficar mudo. O código antigo deles segue no arquivo, sem
// rota: a tela "Pedido ao fornecedor" do sistema ainda usa a fila do fornecedor.
const COMANDOS_DESLIGADOS = new Set([
  '/nova', '/lista', '/feito', '/feitas', '/reabrir', '/apagar', '/instrucoes',
  '/stories', '/anular', '/desanular', '/adicionar',
  '/pedido', '/fornecedor', '/traduzir', '/atualizar', '/contagem', '/refazerfechamento',
]);
const RE_DESCONTO_DESLIGADO = /^\+\s*(\d+(?:[.,]\d{1,2})?\s+)?DESCONTO\b/i;
function comandoDesligado(cmd, text) {
  if (COMANDOS_DESLIGADOS.has(cmd)) return cmd;
  return RE_DESCONTO_DESLIGADO.test(String(text || '')) ? '+DESCONTO' : null;
}
const textoDesligado = (c) => `🚫 \`${c}\` foi desligado. Mande /comandos para ver o que vale neste grupo.`;

// 10/12/2026: comando na primeira linha com linhas de venda (ou entrada)
// embaixo. Antes o comando rodava e as linhas eram ignoradas sem aviso. Agora
// nada é executado e o bot avisa. Ficam de fora os comandos que LEEM as linhas
// de baixo (/atacado, /troca, /consignado, /poddomes, /levar, /tirar) e o
// /meia junto com a venda, que tem caminho próprio.
const AVISO_COMANDO_COM_VENDA = '⚠️ Não registrei. Mande o comando e a venda em mensagens separadas.';
const COMANDOS_COM_LINHAS = new Set(['/atacado', '/troca', '/consignado', '/poddomes', '/levar', '/tirar']);
function comandoComVendaEmbaixo(text, cmd, { contarMeia = false } = {}) {
  if (!cmd || cmd.charAt(0) !== '/' || COMANDOS_COM_LINHAS.has(cmd)) return false;
  if (cmd === '/meia' && !contarMeia) return false;
  // /setgrupo... leva o número do grupo, que é negativo ("-100123"): não é venda.
  if (cmd.startsWith('/setgrupo')) return false;
  const [primeira, ...resto] = String(text || '').split('\n').map(l => l.trim());
  // na própria linha do comando só conta "-1 Produto" (sinal, quantidade e nome)
  if (/^\/\S+\s+[-+]\s*\d+\s+\S/.test(primeira)) return true;
  return resto.some(l => /^[-+]\s*[0-9A-Za-zÀ-ÿ]/.test(l));
}

const AVISO_TEXTO_EXEMPLOS = '🛑 Essa mensagem parece um texto com vários exemplos, não um lançamento. Não gravei nada. Se for venda de verdade, mande só as linhas da venda.';
function pareceTextoDeExemplos(todasLinhas, linhasEstoque, registros) {
  const baixas = linhasEstoque.filter(l => l.startsWith('-')).length;
  const entradas = linhasEstoque.filter(l => l.startsWith('+')).length;
  const comandoNoMeio = (todasLinhas || []).some(l => /^\/[a-zçã_]/i.test(String(l).trim()));
  const lancamentos = baixas + entradas + (registros || []).length;
  if (entradas && (baixas || (registros || []).length)) return true;
  return comandoNoMeio && lancamentos > 0;
}

// Estoque agora vive no Supabase. Toda leitura/escrita passa por RPCs:
//   bot_ler_estoque       -> leitura (comandos /estoque, /zerados, etc.)
//   bot_movimentar_estoque -> baixa/entrada (mensagens - / +)
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const BOT_SYNC_TOKEN = process.env.BOT_SYNC_TOKEN;

// De onde veio a mensagem que está sendo atendida (grupo, pessoa e, quando ela
// disse, o estoque). O banco usa isso para saber de qual estoque é o movimento
// quando o estoque está dividido. Só texto simples: cabeçalho não leva acento.
function cabecalhosEstoque() {
  const ctx = contextoErro.getStore();
  if (!ctx) return {};
  const limpo = (v) => String(v).normalize('NFD').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 60);
  const h = {};
  if (ctx.chat != null && limpo(ctx.chat)) h['x-bot-chat'] = limpo(ctx.chat);
  if (ctx.user != null && limpo(ctx.user)) h['x-bot-user'] = limpo(ctx.user);
  if (ctx.estoque && limpo(ctx.estoque)) h['x-bot-estoque'] = limpo(ctx.estoque);
  return h;
}

async function callRpc(fn, body) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) throw new Error('SUPABASE_URL/SUPABASE_ANON_KEY não definidos');
  if (!BOT_SYNC_TOKEN) throw new Error('BOT_SYNC_TOKEN não definido');
  const fetch = (await import('node-fetch')).default;
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
      ...cabecalhosEstoque(),
    },
    body: JSON.stringify(body),
  });
  const texto = await resp.text();
  let data = null;
  try { data = texto ? JSON.parse(texto) : null; } catch (_) { /* resposta não-JSON */ }
  if (!resp.ok) {
    const detalhe = data && (data.message || data.error) ? (data.message || data.error) : texto.slice(0, 200);
    throw new Error(`Supabase ${fn} HTTP ${resp.status}: ${detalhe}`);
  }
  return data;
}

function splitMessage(text, max = 3800) {
  if (text.length <= max) return [text];
  const parts = [];
  let buf = '';
  const linhas = [];
  for (const l of text.split('\n')) {
    for (let i = 0; i < l.length || i === 0; i += max) linhas.push(l.slice(i, i + max));
  }
  for (const line of linhas) {
    if (buf && (buf + '\n' + line).length > max) {
      parts.push(buf);
      buf = line;
    } else {
      buf = buf ? buf + '\n' + line : line;
    }
  }
  if (buf) parts.push(buf);
  return parts;
}

function escapeMd(s) {
  return (s || '').toString().replace(/([_*`\[\]])/g, '\\$1');
}

// Falha de CONEXÃO (sem resposta nenhuma do Telegram: "request to ... failed,
// reason: ") é passageira: tenta de novo 3 vezes, com 1 s e 3 s de espera.
// O erro que sobra não leva o endereço (que tem o token).
const ESPERAS_TELEGRAM_MS = [1000, 3000];
async function postTelegram(metodo, corpo) {
  const fetch = (await import('node-fetch')).default;
  for (let tentativa = 0; ; tentativa++) {
    try {
      return await fetch(`${TELEGRAM_API}/${metodo}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(corpo),
      });
    } catch (err) {
      if (tentativa >= ESPERAS_TELEGRAM_MS.length) {
        const e = new Error(`Telegram ${metodo} sem conexão após ${tentativa + 1} tentativas: ${semToken(err.code || err.message)}`);
        e.semConexaoTelegram = true;
        throw e;
      }
      await new Promise(r => setTimeout(r, ESPERAS_TELEGRAM_MS[tentativa]));
    }
  }
}

async function sendTelegram(chatId, text) {
  for (const chunk of splitMessage(text)) {
    const resp = await postTelegram('sendMessage', { chat_id: chatId, text: chunk, parse_mode: 'Markdown' });
    if (!resp.ok) {
      // Markdown malformado derruba o envio: reenvia como texto puro. Os dois
      // erros agora VÃO PRO LOG — antes sumiam em silêncio, e o bot mudo não
      // deixava rastro nenhum pra investigar.
      const motivo = await resp.text().catch(() => '');
      console.error(`sendTelegram markdown falhou (${resp.status}): ${motivo.slice(0, 200)}`);
      const retry = await postTelegram('sendMessage', { chat_id: chatId, text: chunk });
      if (!retry.ok) {
        const motivo2 = await retry.text().catch(() => '');
        console.error(`sendTelegram texto puro falhou (${retry.status}): ${motivo2.slice(0, 200)}`);
      }
    }
  }
}

// Lê o estoque da RPC bot_ler_estoque (retorno agrupado por modelo) e achata
// para a lista { modelo, sabor, qtd } que os handlers de leitura consomem.
async function readEstoque(estoqueNome) {
  const data = estoqueNome
    ? await callRpc('bot_ler_estoque_de', { p_token: BOT_SYNC_TOKEN, p_filtro: 'todos', p_estoque: estoqueNome })
    : await callRpc('bot_ler_estoque', { p_token: BOT_SYNC_TOKEN });
  const produtos = [];
  for (const grupo of data || []) {
    const modelo = (grupo.modelo || '').toString().trim();
    // Marca do modelo ("Tabacaria", "Complementos", "Ignite"). Só o /estoque
    // usa, pra separar pod do resto; vazia quando o banco não mandar.
    const marca = (grupo.marca ?? '').toString().trim();
    for (const s of grupo.sabores || []) {
      produtos.push({
        modelo,
        marca,
        sabor: (s.sabor || '').toString().trim(),
        qtd: parseInt(s.qty, 10) || 0,
      });
    }
  }
  return produtos.filter(p => p.modelo || p.sabor);
}

// ---------------------------------------------------------------------------
// Registros do Rod: DESPESA ("+25 ENTREGA") e DINHEIRO ("+100 DINHEIRO"),
// e os ESTORNOS dos dois com o mesmo formato no negativo ("-50 DINHEIRO",
// "-25 ENTREGA erro de digitação"). Estorno é o MESMO lançamento com valor
// negativo: os totais são soma da coluna, então saem líquidos sozinhos.
//
// COLISÃO DE PREFIXO: "+" é a reposição de estoque e "-" é a BAIXA DE VENDA —
// o comando mais usado do bot. Nos dois casos o desempate é a PRIMEIRA PALAVRA
// depois do número, e só ela:
//   1. DINHEIRO (palavra reservada, categoria própria)  -> tipo 'dinheiro'
//   2. linha terminada em ROD isolado (formato antigo)  -> tipo 'despesa'
//   3. palavra na lista `bot_despesa_palavras` do banco -> tipo 'despesa'
//   4. qualquer outra coisa                             -> estoque (inalterado)
// Produto com typo cai no caso 4 e continua respondendo "não encontrado": a
// regra NUNCA transforma erro de digitação de produto em despesa silenciosa —
// e isso vale em dobro no "-", onde a linha engolida seria uma VENDA.
//
// O caso 2 (sufixo ROD) é de propósito só do "+": era um formato de despesa,
// nunca de venda. Estender ele ao "-" criaria mais um jeito de uma linha de
// venda virar estorno, sem ninguém ter pedido.
//
// Os dois sinais contábeis são opostos e por isso não podem virar o mesmo tipo:
// despesa = a loja DEVE ao Rod; dinheiro = o Rod está COM dinheiro da loja.
// ---------------------------------------------------------------------------

const RE_DESPESA_ROD = /^\+\s*(\d+(?:[.,]\d{1,2})?)\s+(\S.*?)\s+rod\s*$/i;
// "+25 ROD" (valor sem descrição): não é estoque nem despesa válida — vira aviso
// de uso, senão o estoque responderia "produto não encontrado: ROD".
const RE_DESPESA_ROD_SEM_DESC = /^\+\s*\d+(?:[.,]\d{1,2})?\s+rod\s*$/i;
// "±VALOR PALAVRA [complemento livre]" — sinal m[1], palavra m[3], resto m[4].
const RE_VALOR_PALAVRA = /^([+-])\s*(\d+(?:[.,]\d{1,2})?)\s+(\S+)(?:\s+(.*\S))?\s*$/;

// Palavra reservada do dinheiro em mãos. NÃO entra em bot_despesa_palavras.
const PALAVRA_DINHEIRO = 'DINHEIRO';

// Rede de segurança: se o config sumir ou o banco estiver fora do ar, estas
// palavras continuam valendo. Tipo NOVO de despesa é update no config (sem
// deploy) — esta lista existe só pra não deixar o Rod sem registrar nada.
const PALAVRAS_DESPESA_PADRAO = ['ENTREGA', 'UBER', 'GASOLINA'];

// Cache das chaves de configuração (~1 min). A falha TAMBÉM é cacheada: desde
// que o "-" entrou na rota das despesas, toda linha de venda passa por aqui, e
// sem cachear o erro o bot pagaria um round-trip morto a cada baixa com o banco
// fora do ar. Recuperar em até 1 min é o mesmo prazo de uma mudança no config.
const CONFIG_TTL_MS = 60 * 1000;
const cacheConfig = new Map(); // key -> { at, valor }

// Valor de uma chave da integration_config. Nunca lança: erro vira '' (e o
// chamador decide o fallback).
async function lerConfig(key) {
  const cache = cacheConfig.get(key);
  if (cache && Date.now() - cache.at < CONFIG_TTL_MS) return cache.valor;
  let valor = '';
  try {
    const d = await callRpc('bot_config', { p_token: BOT_SYNC_TOKEN, p_key: key });
    if (d && d.ok !== false) valor = String(d.valor ?? '');
  } catch (err) {
    console.error(`bot_config ${key}:`, err.message);
  }
  cacheConfig.set(key, { at: Date.now(), valor });
  return valor;
}

// Grava uma chave e já invalida o cache — senão o /setgrupopedidos levaria até
// um minuto pra valer, e o dono testaria no grupo achando que não funcionou.
async function gravarConfig(key, valor) {
  try {
    const d = await callRpc('bot_config_set', {
      p_token: BOT_SYNC_TOKEN, p_key: key, p_valor: String(valor),
    });
    if (!d || d.ok === false) return false;
    cacheConfig.set(key, { at: Date.now(), valor: String(valor) });
    return true;
  } catch (err) {
    console.error(`bot_config_set ${key}:`, err.message);
    return false;
  }
}

// ---------------------------------------------------------------------------
// ESTOQUE DIVIDIDO (Rodrigo / Gabriel)
//
// Cada vendedor tem o estoque dele e um grupo "Comprovantes <nome>". O grupo
// define o estoque: baixa e comprovante mandados lá saem do estoque daquele
// vendedor e contam para ele, seja quem for que mandou. Tudo isso só vale com
// a chave `estoque_dividido` ligada no banco; desligada, o bot age como antes.
// ---------------------------------------------------------------------------
const ESTADO_ESTOQUE_MS = 20000;
let _estadoEstoque = null;
let _estadoEstoqueEm = 0;
const ESTADO_ESTOQUE_PADRAO = () => ({ dividido: false, ativo: null, estoques: [], grupoAntigo: VENDAS_CHAT_ID });

async function estadoEstoque(forcar = false) {
  if (!forcar && _estadoEstoque && Date.now() - _estadoEstoqueEm < ESTADO_ESTOQUE_MS) return _estadoEstoque;
  try {
    const d = await contextoErro.run(null, () => callRpc('bot_estoque_estado', { p_token: BOT_SYNC_TOKEN }));
    _estadoEstoque = {
      dividido: !!(d && d.dividido),
      ativo: (d && d.ativo) || null,
      estoques: Array.isArray(d && d.estoques) ? d.estoques : [],
      grupoAntigo: String((d && d.grupo_antigo) || VENDAS_CHAT_ID),
    };
    _estadoEstoqueEm = Date.now();
  } catch (err) {
    // Sem resposta do banco: vale o último estado conhecido; sem nenhum, o
    // bot age como antes da divisão (o banco ainda barra o que não pode).
    console.error('bot_estoque_estado:', err.message);
    if (!_estadoEstoque) return { ...ESTADO_ESTOQUE_PADRAO(), falhou: true };
  }
  return _estadoEstoque;
}

// "Gabriel", "do rod", "é do gabriel:" -> nome do estoque; null se não der
// para saber (nenhum ou mais de um). Mesma regra do banco (estoque_por_nome).
function estoqueDoTexto(texto, est) {
  const t = semAcento(String(texto || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!t) return null;
  const palavras = t.split(' ');
  const achados = (est.estoques || []).filter(e => {
    const n = semAcento(String(e.nome || '')).toLowerCase();
    return t === n.slice(0, 1) || palavras.some(w => w.length >= 3 && w.slice(0, 3) === n.slice(0, 3));
  });
  return achados.length === 1 ? achados[0].nome : null;
}

// Linha que é só o nome de um estoque ("Gabriel", "Estoque do Rodrigo:"),
// usada em cima da lista de entrada.
function ehLinhaDeEstoque(linha, est) {
  const t = String(linha || '').trim();
  if (!t || /\d/.test(t) || /^[-+/]/.test(t) || t.split(/\s+/).length > 4) return false;
  return !!estoqueDoTexto(t, est);
}

function tituloEhComprovantes(titulo) {
  return /comprovante/.test(semAcento(String(titulo || '')).toLowerCase());
}

// Grupos com "comprovante" no nome que o banco não quis ligar: não insiste a
// cada mensagem.
const gruposRecusados = new Map();

// Nome do vendedor dono deste grupo, ou null. Grupo novo chamado
// "Comprovantes <nome>" é ligado sozinho na primeira mensagem (como o do
// Estoque 2). `conhecidos` = grupos que já têm outro papel: nunca viram estoque.
async function vendedorDoGrupo(chat, conhecidos) {
  if (!chat || chat.type === 'private') return null;
  const id = String(chat.id);
  let est = await estadoEstoque();
  const achou = est.estoques.find(e => e.chat_id && String(e.chat_id) === id);
  if (achou) return achou.nome;
  if (est.falhou || conhecidos.includes(id) || !tituloEhComprovantes(chat.title)) return null;
  if (!est.estoques.some(e => !e.chat_id)) return null;
  if ((gruposRecusados.get(id) || 0) > Date.now()) return null;
  try {
    const r = await callRpc('bot_estoque_grupo', { p_token: BOT_SYNC_TOKEN, p_chat_id: id, p_titulo: chat.title || '' });
    if (r && r.ok) {
      est = await estadoEstoque(true);
      if (!r.ja) await sendTelegram(id, textoGrupoLigado(r.nome, est.dividido));
      return r.nome;
    }
    gruposRecusados.set(id, Date.now() + 10 * 60 * 1000);
  } catch (err) {
    console.error('bot_estoque_grupo:', err.message);
  }
  return null;
}

function textoGrupoLigado(nome, dividido) {
  const n = escapeMd(String(nome));
  return [
    `✅ Este grupo agora é o do *estoque do ${n}*.`,
    dividido
      ? `Baixa e comprovante mandados aqui saem do estoque do ${n} e contam para ele, seja quem for que mandar.`
      : `Ele começa a valer na virada do estoque. Até lá, baixa e comprovante continuam no grupo antigo.`,
    '',
    'Ao assumir o turno, mande `/ativar` para os sites mostrarem o seu estoque. Quem sai pode deixar pronto o do colega: `/ativar Rodrigo`.',
  ].join('\n');
}

const AVISO_GRUPO_ANTIGO = '⚠️ Este grupo ficou só para consulta. Baixa e comprovante agora vão no grupo *Comprovantes* do seu estoque (Rodrigo ou Gabriel).';
const AVISO_GRUPO_EM_ESPERA = '⏳ Este grupo começa a valer na virada do estoque. Por enquanto, baixa e comprovante vão no grupo antigo.';

// Grupos que recebem os avisos de venda (resumo, fechamento, lembrete): os
// dois "Comprovantes" depois da virada; o grupo antigo antes dela.
async function gruposVendas() {
  const est = await estadoEstoque();
  const ids = est.dividido ? est.estoques.map(e => e.chat_id).filter(Boolean).map(String) : [];
  return ids.length ? ids : [VENDAS_CHAT_ID];
}
async function ehChatDeVendas(chatId) {
  const k = String(chatId);
  return k === VENDAS_CHAT_ID || (await gruposVendas()).includes(k);
}
async function sendVendas(texto) {
  for (const id of await gruposVendas()) await sendTelegram(id, texto);
}

// Pergunta "de qual estoque?" esperando resposta: chat:pessoa -> o que foi mandado.
const perguntasEstoque = new Map();
const PERGUNTA_ESTOQUE_MS = 10 * 60 * 1000;
function guardarPerguntaEstoque(chatId, from, dados) {
  perguntasEstoque.set(`${chatId}:${from && from.id}`, { ...dados, expira: Date.now() + PERGUNTA_ESTOQUE_MS });
}
function perguntaEstoquePendente(chatId, fromId) {
  const k = `${chatId}:${fromId}`;
  const p = perguntasEstoque.get(k);
  if (!p) return null;
  if (p.expira < Date.now()) { perguntasEstoque.delete(k); return null; }
  return p;
}
function textoPerguntaEstoque(est, repetida) {
  const nomes = (est.estoques || []).map(e => e.nome);
  const opcoes = nomes.length ? nomes.join(' ou ') : 'Rodrigo ou Gabriel';
  return repetida
    ? `🤔 Não entendi de qual estoque é. Responda só o nome: ${opcoes}.`
    : `📦 De qual estoque é? Responda aqui: ${opcoes}.\n_Nada foi lançado ainda._`;
}

// /ativar — o vendedor ativa o estoque dele ao assumir o turno; com o nome
// (`/ativar Gabriel`) vendedor ou sócio ativa o de qualquer um dos dois. Os sites passam a mostrar esse estoque.
function textoAtivado(d) {
  const quem = d.por ? ` (ativado pelo ${escapeMd(String(d.por))}${d.hora ? ` às ${escapeMd(String(d.hora))}` : ''})` : '';
  const linhas = [`✅ Estoque ativo agora: *${escapeMd(String(d.ativo))}*${quem}`];
  if (!d.dividido) linhas.push('_A divisão do estoque ainda não está ligada: os sites e as baixas seguem como hoje._');
  const pend = Array.isArray(d.pendentes) ? d.pendentes : [];
  if (pend.length && d.anterior) {
    linhas.push('', `📦 Tem ${pend.length} pedido${pend.length > 1 ? 's' : ''} em aberto do estoque do ${escapeMd(String(d.anterior))} (quem estava antes entrega):`);
    for (const p of pend.slice(0, 15)) {
      linhas.push(`• ${escapeMd(String(p.loja || ''))} · ${escapeMd(String(p.hora || ''))} · ${fmtValor(p.total)} · ${escapeMd(String(p.cliente || 'sem nome'))}${p.pago ? ' · já pago' : ''}`);
    }
    if (pend.length > 15) linhas.push(`_…e mais ${pend.length - 15}._`);
  }
  return linhas.join('\n');
}

async function handleAtivar(chatId, text, from) {
  const nome = String(text || '').replace(/^\/ativar(@\S+)?\s*/i, '').trim() || null;
  let d;
  try {
    d = await callRpc('bot_estoque_ativar', { p_token: BOT_SYNC_TOKEN, p_meta: { chat_id: String(chatId), ...metaUsuario(from) }, p_nome: nome });
  } catch (err) {
    console.error('bot_estoque_ativar:', err.message);
    await sendTelegram(chatId, '⚠️ Não consegui ativar agora. Tente de novo.');
    return;
  }
  if (!d || !d.ok) { await sendTelegram(chatId, `⚠️ ${escapeMd(String((d && d.erro) || 'Não consegui ativar.'))}`); return; }
  if (d.ja_ativo) { await sendTelegram(chatId, `✅ O estoque do *${escapeMd(String(d.ativo))}* já é o ativo.`); return; }
  await estadoEstoque(true);
  const texto = textoAtivado(d);
  const destinos = new Set([String(chatId), ...(Array.isArray(d.grupos) ? d.grupos.map(String) : [])]);
  for (const id of destinos) {
    try { for (const p of splitMessage(texto)) await sendTelegram(id, p); }
    catch (err) { console.error(`aviso de estoque ativo em ${id}:`, err.message); }
  }
}

// /meia — os dois trabalharam na mesma venda: o estoque sai de quem deu a
// baixa e a comissão é dividida meio a meio. Vale para a última baixa do grupo
// (todas as linhas da mensagem). `/meia desfazer` tira a marca.
//
// Três jeitos (10/12/2026):
//   /meia sozinho               -> a última venda do grupo (bot_meia, como sempre)
//   /meia respondendo uma venda -> aquela venda (bot_meia_venda)
//   /meia junto com a venda     -> a venda da própria mensagem; quem cuida é o
//                                  handleMovimentos (opts.meia), numa resposta só
const RE_CONTROLE_MEIA = /^\/meia(@\S+)?(?=\s|$)[ \t]*/i;
const RE_MEIA_DESFAZER = /^(desfaz|desfazer|tirar|cancela|cancelar|nao|não)\b/i;
const AVISO_MEIA_SEM_VENDA = '⚠️ Não achei venda para dividir. Mande o /meia junto com a venda ou logo depois dela.';

// Tira a linha (ou o prefixo) "/meia" da mensagem, esteja onde estiver.
// -> { controle, texto, temItem }. "/meia desfazer" continua sendo comando.
function separarControleMeia(texto) {
  let controle = false;
  const linhas = [];
  for (const bruta of String(texto || '').split('\n')) {
    const linha = bruta.trim();
    const m = linha.match(RE_CONTROLE_MEIA);
    if (!m) { linhas.push(bruta); continue; }
    const resto = linha.slice(m[0].length).trim();
    if (RE_MEIA_DESFAZER.test(resto)) return { controle: false, texto: String(texto || '').trim(), temItem: false };
    controle = true;
    if (resto) linhas.push(resto);
  }
  return {
    controle,
    texto: linhas.join('\n').trim(),
    temItem: linhas.some(l => /^[-+]/.test(l.trim())),
  };
}

// De qual venda é cada mensagem (pra achar a venda quando o /meia vem em
// resposta). Só memória: depois de um reinício, o banco acha pela hora.
const VENDAS_POR_MENSAGEM_MAX = 500;
const vendasPorMensagem = new Map(); // `${chatId}:${messageId}` -> [sale_id]
function lembrarVendasDaMensagem(chatId, messageId, ids) {
  if (messageId == null || !ids || !ids.length) return;
  vendasPorMensagem.set(`${chatId}:${messageId}`, ids);
  if (vendasPorMensagem.size > VENDAS_POR_MENSAGEM_MAX) vendasPorMensagem.delete(vendasPorMensagem.keys().next().value);
}

// A mensagem respondida é uma venda? Devolve como o banco deve achá-la, ou
// null quando não é venda (conversa, comando, mensagem de outra coisa).
async function vendaDaMensagemRespondida(chatId, r) {
  const ids = vendasPorMensagem.get(`${chatId}:${r.message_id}`);
  if (ids) return { p_sale_ids: ids };
  if (!r.date) return null;
  const txt = String(r.text || r.caption || '');
  const quando = new Date(Number(r.date) * 1000).toISOString();
  if (r.from && r.from.is_bot) {
    // a confirmação do próprio bot ("Baixa registrada")
    if (!/Baixas? registradas?/.test(txt)) return null;
    let un = 0;
    for (const m of txt.matchAll(/Saiu:\s*(\d+)/g)) un += Number(m[1]);
    for (const m of txt.matchAll(/:\s*-(\d+)\s*\(restante/g)) un += Number(m[1]);
    return { p_msg_ts: quando, p_do_bot: true, p_unidades: un || null };
  }
  const palavras = await palavrasDespesa();
  let un = 0;
  for (const l of txt.split('\n').map(x => x.trim())) {
    if (!l.startsWith('-') || parseRegistroRod(l, palavras)) continue;
    const p = parseMovimentoLine(l);
    if (p && !p.invalid) un += p.qtd;
  }
  if (!un) return null;
  return { p_msg_ts: quando, p_do_bot: false, p_unidades: un };
}

// O /meia veio na mesma mensagem da venda: divide as vendas que acabaram de
// entrar (pelos ids, nunca "a última") e devolve as linhas da confirmação.
async function linhasMeiaJunto(chatId, baixasOk, from) {
  if (!baixasOk.length) return ['🤝 _Comissão não dividida: nenhuma venda entrou nessa mensagem._'];
  let d = null;
  try {
    d = await callRpc('bot_meia_venda', {
      p_token: BOT_SYNC_TOKEN, p_meta: { chat_id: String(chatId), ...metaUsuario(from) },
      p_sale_ids: baixasOk.map(r => r.saleId),
    });
  } catch (err) {
    console.error('bot_meia_venda (junto):', err.message);
    return ['⚠️ A venda entrou, mas não consegui dividir a comissão. Mande `/meia` sozinho agora.'];
  }
  if (!d || !d.ok) {
    return [`⚠️ A venda entrou, mas a comissão não foi dividida: ${escapeMd(String((d && d.erro) || 'tente mandar /meia sozinho agora.'))}`];
  }
  return [
    `🤝 *Comissão dividida:* metade para ${escapeMd(String(d.dono))}, metade para ${escapeMd(String(d.outro))}.`,
    '_Errou? Mande_ `/meia desfazer`',
  ];
}

async function handleMeia(chatId, text, from, respondida) {
  const desfazer = /^\/meia(@\S+)?\s+(desfaz|desfazer|tirar|cancela|cancelar|nao|não)\b/i.test(String(text || ''));
  const meta = { chat_id: String(chatId), ...metaUsuario(from) };
  let d;
  try {
    if (respondida) {
      const alvo = await vendaDaMensagemRespondida(chatId, respondida);
      if (!alvo) {
        await sendTelegram(chatId, '⚠️ A mensagem respondida não é uma venda. Responda à mensagem da venda, ou mande o /meia junto com a venda ou logo depois dela.');
        return;
      }
      d = await callRpc('bot_meia_venda', { p_token: BOT_SYNC_TOKEN, p_meta: meta, ...alvo, p_desfazer: desfazer });
    } else {
      d = await callRpc('bot_meia', { p_token: BOT_SYNC_TOKEN, p_meta: meta, p_desfazer: desfazer });
    }
  } catch (err) {
    console.error('bot_meia:', err.message);
    await sendTelegram(chatId, '⚠️ Não consegui marcar a meia comissão. Tente de novo.');
    return;
  }
  if (!d || !d.ok) {
    const erro = String((d && d.erro) || 'Não consegui marcar.');
    await sendTelegram(chatId, /^Não achei venda nas últimas/.test(erro) ? AVISO_MEIA_SEM_VENDA : `⚠️ ${escapeMd(erro)}`);
    return;
  }
  const itens = escapeMd(String(d.itens || ''));
  if (d.desfeito) {
    await sendTelegram(chatId, d.estava_marcada
      ? `↩️ Meia comissão desfeita: ${itens} (${escapeMd(String(d.quando))}). A comissão volta inteira para ${escapeMd(String(d.dono))}.`
      : `ℹ️ ${respondida ? 'Essa venda' : 'A última venda'} (${itens}) não estava como meia comissão.`);
    return;
  }
  await sendTelegram(chatId, d.ja_marcada
    ? `🤝 _Já estava como meia comissão:_ ${itens}`
    : `🤝 *Meia comissão:* ${itens} (${escapeMd(String(d.quando))})\nMetade para ${escapeMd(String(d.dono))}, metade para ${escapeMd(String(d.outro))}. O estoque saiu de ${escapeMd(String(d.dono))}.\n_Errou? Mande_ \`/meia desfazer\``);
}

// Conta o uso de cada comando (para saber o que ninguém usa). Nunca atrapalha.
function registrarUso(chave, chat) {
  if (!chave || chave === 'mensagem' || chave === 'webhook') return;
  contextoErro.run(null, () => callRpc('bot_uso_registrar', { p_token: BOT_SYNC_TOKEN, p_chave: String(chave), p_chat: chat != null ? String(chat) : null }))
    .catch(() => {});
}

async function palavrasDespesa() {
  const csv = await lerConfig('bot_despesa_palavras');
  const doBanco = csv.split(',').map(x => x.trim().toUpperCase()).filter(Boolean);
  return doBanco.length ? doBanco : PALAVRAS_DESPESA_PADRAO;
}

// Só pro teste: todo estado de módulo que atravessa mensagens (cache de
// config, lista de fornecedor pendente, última marcação de atacado) vaza de um
// caso pro outro e faz teste passar — ou falhar — pelo motivo errado.
function _resetEstadoTeste() {
  perguntasLevar.clear();
  _estadoEstoque = null; _estadoEstoqueEm = 0; perguntasEstoque.clear(); gruposRecusados.clear();
  cacheConfig.clear();
  migracoesFeitas.clear(); gruposDesconhecidos.clear();
  VENDAS_CHAT_ID = String(process.env.VENDAS_CHAT_ID || '-4938589018');
  REPOSICAO_CHAT_ID = String(process.env.REPOSICAO_CHAT_ID || '-5332904723');
  fornecedorPendente.clear();
  correcaoListada.clear();
  vendasPorMensagem.clear();
  ultimaMarcacao.clear();
  caixaListado.clear();
  lembreteChipsEnviado = '';
  cacheGrupoTarefas = null;
  ultimaFixada = null;
}

// Só pro teste: espera a atualização da fixada que um comando deixou rodando,
// senão ela cai no meio do teste seguinte.
function _esperarFixadaTeste() {
  return filaFixada;
}

// "+DESCONTO 20 cliente levou 5" (ou "+20 DESCONTO cliente levou 5"): desconto
// combinado com o cliente na ÚLTIMA baixa de quem mandou. Só no "+" — no "-"
// a linha continua sendo baixa/estorno como sempre.
const RE_DESCONTO_1 = /^\+\s*DESCONTO\s*(\d+(?:[.,]\d{1,2})?)(?:\s+(.*\S))?\s*$/i;
const RE_DESCONTO_2 = /^\+\s*(\d+(?:[.,]\d{1,2})?)\s+DESCONTO(?:\s+(.*\S))?\s*$/i;
function parseDesconto(raw) {
  if (!/^\+\s*(\d+(?:[.,]\d{1,2})?\s+)?DESCONTO\b/i.test(raw)) return null;
  const m = raw.match(RE_DESCONTO_1) || raw.match(RE_DESCONTO_2);
  const valor = m ? parseFloat(m[1].replace(',', '.')) : 0;
  if (!m || !(valor > 0)) return { tipo: 'desconto', invalid: true, raw };
  return { tipo: 'desconto', valor, motivo: (m[2] || '').trim(), raw };
}

// `palavras` é a lista já resolvida (o parser é síncrono de propósito: o
// webhook busca a lista uma vez por mensagem e reusa em todas as linhas).
function parseRegistroRod(line, palavras) {
  const raw = (line || '').trim();
  const sinal = raw.charAt(0);
  if (sinal !== '+' && sinal !== '-') return null;
  const desconto = parseDesconto(raw);
  if (desconto) return desconto;
  if (RE_DESPESA_ROD_SEM_DESC.test(raw)) return { invalid: true, raw };

  const m = raw.match(RE_VALOR_PALAVRA);
  const palavra = m ? m[3].toUpperCase() : null;
  // Estorno é o mesmo lançamento com o valor negativo — não existe RPC nem
  // tipo separado pra ele.
  const bruto = m ? parseFloat(m[2].replace(',', '.')) : null;
  const valor = bruto ? (m[1] === '-' ? -bruto : bruto) : null;
  const resto = m ? [m[3], m[4]].filter(Boolean).join(' ').trim() : '';

  // 1. DINHEIRO tem prioridade sobre tudo: é palavra reservada.
  if (palavra === PALAVRA_DINHEIRO) {
    if (!valor) return { invalid: true, raw };
    return { tipo: 'dinheiro', valor, descricao: resto, raw };
  }

  // 2. Formato antigo "+25 ENTREGA ROD" (só no "+", ver cabeçalho) — antes da
  //    lista, senão "Uber rod" guardaria a descrição com o "rod" grudado no fim.
  const rod = sinal === '+' ? raw.match(RE_DESPESA_ROD) : null;
  if (rod) {
    const v = parseFloat(rod[1].replace(',', '.'));
    const desc = rod[2].trim();
    if (!v || v <= 0 || !desc) return { invalid: true, raw };
    return { tipo: 'despesa', valor: v, descricao: desc, raw };
  }

  // 3. Primeira palavra na lista de despesa (case-insensitive).
  if (palavra && palavras.includes(palavra)) {
    if (!valor) return { invalid: true, raw };
    return { tipo: 'despesa', valor, descricao: resto, raw };
  }

  return null; // 4. estoque
}

// Venda de atacado: a palavra "atacado" em qualquer posição da linha. Ela é
// ARRANCADA da descrição antes da busca do produto — senão "elfbar 30000 cherry
// atacado" não acharia nada, e uma palavra de controle viraria erro de produto.
const RE_ATACADO = /\batacado\b/gi;

function extrairAtacado(desc) {
  if (!RE_ATACADO.test(desc)) { RE_ATACADO.lastIndex = 0; return { atacado: false, desc }; }
  RE_ATACADO.lastIndex = 0;
  return { atacado: true, desc: desc.replace(RE_ATACADO, ' ').replace(/\s+/g, ' ').trim() };
}

function parseMovimentoLine(line) {
  const raw = line.trim();
  if (!raw) return null;
  const c = raw.charAt(0);
  if (c === '-') {
    const m = raw.match(/^-(\d+)\s+(.+)$/) || raw.match(/^-(.+)$/);
    if (!m) return null;
    const qtd = m[2] ? parseInt(m[1], 10) : 1;
    const bruta = m[2] ? m[2].trim() : m[1].trim();
    const { atacado, desc } = extrairAtacado(bruta);
    // "-6 atacado" (só a palavra de controle) não é venda de nada.
    if (!desc || !qtd || qtd <= 0) return { op: 'baixa', invalid: true, raw };
    return { op: 'baixa', qtd, desc, atacado, raw };
  }
  if (c === '+') {
    const m = raw.match(/^\+(\d+)\s+(.+)$/);
    if (!m) return { op: 'entrada', invalid: true, raw };
    const qtd = parseInt(m[1], 10);
    // Entrada não é venda: a palavra sai da descrição, mas não marca nada.
    const { desc } = extrairAtacado(m[2].trim());
    if (!desc || !qtd || qtd <= 0) return { op: 'entrada', invalid: true, raw };
    return { op: 'entrada', qtd, desc, raw };
  }
  return null;
}

// Grupo de REPOSIÇÃO aceita linha SEM prefixo como entrada: "Elfbar 40000 ice king 5"
// = +5. Só vira entrada se a linha terminar com número — o resto é conversa (ignora).
function parseLinhaReposicaoSemPrefixo(line) {
  const m = line.trim().match(/^([^+\-/].*?)\s+(\d+)$/);
  if (!m) return null;
  const desc = m[1].trim();
  const qtd = parseInt(m[2], 10);
  if (!desc || !qtd || qtd <= 0) return null;
  return `+${qtd} ${desc}`;
}

function buildResumoSingle(r) {
  if (!r.ok) return `❌ ${r.msg}`;
  if (r.op === 'baixa') {
    const aviso = r.restante <= 0 ? '\n🔴 _Estoque zerado!_' : r.restante === 1 ? '\n🟡 _Estoque baixo!_' : '';
    const titulo = r.atacado ? '✅ *Baixa registrada (ATACADO)!*' : '✅ *Baixa registrada!*';
    return `${titulo}\n📦 ${r.modelo} – ${r.sabor}\n➖ Saiu: *${r.qtd}*\n📊 Restante: *${r.restante}*${aviso}`;
  }
  return `✅ *Entrada registrada!*\n📦 ${r.modelo} – ${r.sabor}\n➕ Entrou: *${r.qtd}*\n📊 Total agora: *${r.restante}*`;
}

function buildResumoMulti(results) {
  const baixas = results.filter(r => r.ok && r.op === 'baixa');
  const entradas = results.filter(r => r.ok && r.op === 'entrada');
  const erros = results.filter(r => !r.ok);
  const out = [];
  if (baixas.length) {
    out.push('✅ *Baixas registradas:*');
    for (const r of baixas) {
      const marca = r.atacado ? ' _(atacado)_' : '';
      out.push(`📦 ${r.modelo} – ${r.sabor}: -${r.qtd} (restante: ${r.restante})${marca}`);
    }
  }
  if (entradas.length) {
    if (out.length) out.push('');
    out.push('✅ *Entradas registradas:*');
    for (const r of entradas) out.push(`📦 ${r.modelo} – ${r.sabor}: +${r.qtd} (total: ${r.restante})`);
  }
  if (erros.length) {
    if (out.length) out.push('');
    out.push('❌ *Não processados:*');
    for (const r of erros) out.push(`• ${r.msg}`);
  }
  return out.join('\n');
}

// Converte um item de `resultados[]` da RPC bot_movimentar_estoque no formato
// { ok, op, modelo, sabor, qtd, restante } / { ok:false, op, msg } que os
// builders de resposta (buildResumoSingle/Multi) consomem. `opFallback` é a
// operação que o usuário digitou (baixa/entrada), usada quando o resultado de
// erro não traz a direção.
// Modelo desativado no sistema (fora de linha): o banco devolve nao_encontrado
// com fora_de_linha = nome do modelo. Nada é lançado.
function msgForaDeLinha(input, modelo) {
  return `"${input}": modelo fora de linha (${modelo}). Nada foi lançado.`;
}

function mapResultado(r, opFallback) {
  const status = r && r.status;
  const input = (r && r.input) || '(item)';

  if (status === 'ok') {
    const op = r.direction === 'entrada' ? 'entrada' : 'baixa';
    // sale_id vem em todo item ok de BAIXA (entrada não tem: não é venda).
    // É ele que permite marcar atacado na venda certa — cada baixa cria uma
    // venda própria, então numa mensagem com 3 baixas são 3 ids diferentes.
    return {
      ok: true, op, modelo: r.model, sabor: r.flavor, qtd: r.qty,
      restante: r.stock_after,
      flavorId: r.flavor_id != null ? String(r.flavor_id) : undefined,
      saleId: r.sale_id != null ? String(r.sale_id) : undefined,
    };
  }
  if (status === 'nao_encontrado') {
    if (r.fora_de_linha) return { ok: false, op: opFallback, msg: msgForaDeLinha(input, r.fora_de_linha) };
    return { ok: false, op: opFallback, msg: `Produto não encontrado: "${input}"` };
  }
  if (status === 'ambiguo') {
    // A RPC pode devolver a lista de candidatos sob nomes diferentes; tenta os
    // mais prováveis e monta a lista de matches quando existir.
    const matches = r.matches || r.opcoes || r.candidatos || r.candidates || [];
    let msg = `Produto ambíguo: encontrei mais de um match para "${input}". Seja mais específico.`;
    if (Array.isArray(matches) && matches.length) {
      const lista = matches.map(m => {
        if (typeof m === 'string') return m;
        const mod = m.model || m.modelo || '';
        const fla = m.flavor || m.sabor || '';
        return `${mod} – ${fla}`.trim().replace(/^–\s*/, '');
      });
      msg += '\n' + lista.map(x => `• ${x}`).join('\n');
    }
    return { ok: false, op: opFallback, msg };
  }
  if (status === 'qtd_invalida') {
    return { ok: false, op: opFallback, msg: `Quantidade inválida para "${input}"` };
  }
  if (status === 'estoque_insuficiente') {
    const nome = (r.model || r.flavor) ? `${r.model} – ${r.flavor}` : `"${input}"`;
    const tem = r.stock_before != null ? r.stock_before : 0;
    const msg = tem <= 0
      ? `${nome} já está zerado`
      : `${nome} sem estoque suficiente (tem ${tem}, pediu ${r.qty})`;
    return { ok: false, op: opFallback, msg };
  }
  return { ok: false, op: opFallback, msg: `Não processado: "${input}" (${status || 'sem status'})` };
}

async function handleMovimentos(chatId, lines, messageId, forcarAtacado, msgComprovante, from, opts = {}) {
  const parsed = lines.map(parseMovimentoLine).filter(Boolean);
  if (!parsed.length) return;

  // TRAVA DE COMPROVANTE REPETIDO: com foto junto, o comprovante é registrado
  // ANTES da baixa. Se o banco disser que o MESMO CÓDIGO de transação já
  // entrou, nada é baixado — é o golpe de reenviar o comprovante de ontem pra
  // levar pedido novo. Repetido só por VALOR (outro código, ou sem código) não
  // trava: duas vendas de R$ 100 em poucos minutos são normais. Isso custa
  // a latência do Gemini na frente da baixa, e é de propósito: baixar primeiro
  // e descobrir o repetido depois deixaria o estoque já mexido.
  // Foto que não deu pra ler não trava nada: a baixa sai e o bot avisa.
  // VALOR NENHUM aqui: a leitura e o total do dia vão pro grupo de
  // faturamento (publicarComprovante, depois da baixa). O grupo de vendas só
  // vê os avisos sem número.
  let comp = null;
  let avisoComp = null;
  if (opts.compPronto) {
    // Resposta à pergunta "de qual estoque?": o comprovante já foi lido e
    // registrado na primeira vez; ler de novo acusaria comprovante repetido.
    comp = opts.compPronto.comp;
    avisoComp = opts.compPronto.avisoComp;
  } else if (msgComprovante) {
    try {
      comp = await registrarComprovante(chatId, msgComprovante);
    } catch (err) {
      // Rede de segurança: a baixa não pode cair por causa da foto.
      console.error('comprovante junto da baixa:', err.message);
    }
    if (comp && comp.duplicado && comp.motivo === 'codigo') {
      await sendTelegram(chatId, AVISO_COMPROVANTE_DUPLICADO);
      return;
    }
    avisoComp = comp ? avisoComprovanteVendas(comp) : AVISO_COMPROVANTE_ILEGIVEL;
  }

  // Linhas que o parser entendeu viram itens { produto, qty } para a RPC; qty
  // negativo = baixa, positivo = entrada. Linhas com formato inválido (sem dar
  // pra extrair produto/qtd) são respondidas localmente, sem ir à RPC.
  // ATACADO é da MENSAGEM inteira, não da linha: a palavra em qualquer lugar
  // marca TODAS as baixas daquela mensagem. Marcar só a linha onde a palavra
  // aparece deixaria as outras como varejo sem ninguém perceber.
  // `forcarAtacado` é o caso do cabeçalho ("/atacado" + pedido colado embaixo).
  const pediuAtacado = !!forcarAtacado || parsed.some(i => i.atacado);

  const items = [];
  const plan = [];
  for (const item of parsed) {
    if (item.invalid) {
      plan.push({ invalid: true, op: item.op, raw: item.raw });
    } else {
      plan.push({ op: item.op, itemIndex: items.length, atacado: pediuAtacado && item.op === 'baixa' });
      items.push({ produto: item.desc, qty: item.op === 'baixa' ? -item.qtd : item.qtd });
    }
  }

  let resultados = [];
  // `vendedor`: nome de quem deu a baixa, null = Telegram não ligado a ninguém
  // (/sou). undefined = a resposta não trouxe o campo, e aí não se diz nada.
  let vendedor;
  let dataEstoque = null;
  if (items.length) {
    const data = await callRpc('bot_movimentar_estoque', {
      p_token: BOT_SYNC_TOKEN,
      p_items: items,
      // `atacado` aqui é só procedência: a marca que a bot_comissao lê é a
      // palavra no `notes`, gravada pela bot_marcar_atacado logo abaixo.
      // user_id/nome/username: é por eles que o banco grava QUEM vendeu.
      p_meta: { chat_id: chatId, message_id: messageId, atacado: pediuAtacado || undefined, estoque: opts.estoque || undefined, ...metaUsuario(from) },
    });
    // Estoque dividido: grupo antigo só para consulta.
    if (data && data.grupo_antigo) {
      await sendTelegram(chatId, AVISO_GRUPO_ANTIGO + (comp ? '\n_O comprovante desta mensagem ficou registrado._' : ''));
      return;
    }
    // Estoque dividido: o banco não sabe de qual estoque é (veio de fora dos
    // grupos "Comprovantes"). Pergunta e espera a resposta; nada foi lançado.
    if (data && data.precisa_estoque) {
      const tentativas = (opts.tentativas || 0) + 1;
      if (tentativas > 2) {
        await sendTelegram(chatId, '⚠️ Não entendi de qual estoque é. *Nada foi lançado.* Mande de novo.' + (comp ? '\n_O comprovante ficou registrado._' : ''));
        return;
      }
      guardarPerguntaEstoque(chatId, from, { lines, messageId, forcarAtacado, msgComprovante, from, tentativas, meia: !!opts.meia, compPronto: (comp || avisoComp) ? { comp, avisoComp } : null });
      await sendTelegram(chatId, textoPerguntaEstoque(await estadoEstoque(), tentativas > 1));
      return;
    }
    resultados = (data && data.resultados) || [];
    if (data && 'vendedor' in data) vendedor = data.vendedor;
    if (data && data.estoque) dataEstoque = data.estoque;
  }

  const results = [];
  for (const p of plan) {
    if (p.invalid) {
      const exemplo = p.op === 'entrada' ? '+1 Ignite 5500 Grape Ice' : '-1 Ignite 5500 Grape Ice';
      results.push({ op: p.op, ok: false, msg: `Formato inválido: \`${p.raw}\` — use \`${exemplo}\`` });
      continue;
    }
    const mapped = mapResultado(resultados[p.itemIndex], p.op);
    if (p.atacado) mapped.atacado = true;
    // Contador reserva do resumo diário (cron 3h; a fonte é o banco): cada baixa ok
    // é registrada por modelo, como era feito na lógica antiga da planilha.
    if (mapped.ok && mapped.op === 'baixa') registrarVenda(mapped.modelo, mapped.qtd);
    results.push(mapped);
  }

  const linhasMsg = [results.length === 1 ? buildResumoSingle(results[0]) : buildResumoMulti(results)];

  // A marca só faz sentido nas baixas que de fato entraram: numa baixa que
  // falhou, marcar acertaria a venda ANTERIOR.
  const aMarcar = results.filter(r => r.ok && r.op === 'baixa' && r.atacado);
  if (aMarcar.length) linhasMsg.push(...(await marcarVendasAtacado(chatId, aMarcar, from)));

  const baixasOk = results.filter(r => r.ok && r.op === 'baixa' && r.saleId);
  lembrarVendasDaMensagem(chatId, messageId, baixasOk.map(r => r.saleId));

  // De quem é a venda: só quando alguma baixa entrou (entrada não é venda).
  if (dataEstoque && results.some(r => r.ok)) linhasMsg.push(`📦 Estoque: ${escapeMd(String(dataEstoque))}`);
  if (results.some(r => r.ok && r.op === 'baixa') && vendedor !== undefined) {
    linhasMsg.push(vendedor
      ? `👤 Venda de: ${escapeMd(String(vendedor))}`
      : '⚠️ Essa venda ficou sem vendedor. Mande /sou SeuNome uma vez para ligar seu Telegram.');
  }

  // /meia na mesma mensagem: a venda que acabou de entrar já sai dividida, e
  // o +DINHEIRO da mensagem vem junto, tudo numa confirmação só.
  if (opts.meia) linhasMsg.push(...(await linhasMeiaJunto(chatId, baixasOk, from)));
  if (opts.linhasDepois && opts.linhasDepois.length) linhasMsg.push(...opts.linhasDepois);

  if (avisoComp) linhasMsg.push('', avisoComp);

  try {
    await sendTelegram(chatId, linhasMsg.join('\n'));
  } catch (err) {
    // O estoque JÁ foi lançado: a resposta é que não saiu. O detalhe vai só
    // pro bot_erros; no chat, um aviso simples (sem endereço, sem token). E o
    // resto (chegada do fornecedor, comprovante) continua.
    console.error('resposta da movimentação não enviada:', err.message);
    const okEnt = results.some(r => r.ok && r.op === 'entrada');
    const okBai = results.some(r => r.ok && r.op === 'baixa');
    const oque = okEnt && okBai ? 'Movimentação registrada' : okEnt ? 'Entrada registrada' : okBai ? 'Baixa registrada' : 'Recebi a mensagem';
    try { await sendTelegram(chatId, `⚠️ ${oque}, mas não consegui responder aqui. Confira no sistema.`); } catch (_) { /* segue mudo; já está no bot_erros */ }
  }

  // Entrada de mercadoria: marca o que chegou dos pedidos feitos ao fornecedor.
  const entradasOk = results.filter(r => r.ok && r.op === 'entrada' && r.flavorId);
  if (entradasOk.length) await avisarChegada(chatId, entradasOk.map(r => ({ flavor_id: r.flavorId, qty: r.qtd })));

  // A leitura vai pro faturamento com os itens que de fato saíram.
  if (comp) {
    const itens = results.filter(r => r.ok && r.op === 'baixa').map(r => `${r.qtd}x ${r.modelo} – ${r.sabor}`);
    await publicarComprovante(comp, msgComprovante, itens);
  }
  return true; // a confirmação (com as linhasDepois) saiu daqui
}

// Marca cada venda pelo SEU id — uma chamada por baixa, porque cada baixa cria
// uma venda própria. Uma falha isolada não derruba as outras nem desfaz venda
// nenhuma: o estoque já saiu, e o que fica pendente é só a marca, item a item.
async function marcarVendasAtacado(chatId, baixas, from) {
  const marcadas = [];
  const idsMarcados = [];
  const jaEstavam = [];
  const falhas = [];
  for (const r of baixas) {
    const m = await marcarAtacado(r.saleId);
    // `msg` é texto NOSSO, já com a formatação certa — escapar de novo viraria
    // "bot\\_marcar\\_atacado" na tela. Só o nome do produto passa pelo escapeMd.
    if (!m.ok) falhas.push({ nome: `${r.modelo} – ${r.sabor}`, msg: m.msg });
    else if (m.ja_marcada) jaEstavam.push(`${r.modelo} – ${r.sabor}`);
    else { marcadas.push(`${r.qtd}x ${r.modelo} – ${r.sabor}`); idsMarcados.push(r.saleId); }
  }

  const out = [];
  if (marcadas.length) {
    await lembrarMarcacao(chatId, idsMarcados, marcadas.join(', '), from && from.id);
    out.push(`🏷️ *ATACADO:* ${marcadas.map(escapeMd).join(', ')}`);
    out.push(`_${AVISO_DESFAZER}_`);
  }
  if (jaEstavam.length) out.push(`🏷️ _Já estava marcada: ${jaEstavam.map(escapeMd).join(', ')}_`);
  for (const f of falhas) {
    out.push(`⚠️ Não marquei *${escapeMd(f.nome)}*: ${f.msg} Use /atacado.`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pods x acompanhamentos
//
// O estoque tem chiclete, Fini, Kitkat, essência, pilha — coisas que não são
// pod. Somadas junto, o "total geral" vira um número que não serve pra decidir
// compra nem pra conferir contagem.
//
// A lista vem de integration_config ('bot_nao_pods'), CSV: acompanhamento novo
// é update no config, sem deploy. Um modelo é acompanhamento quando o NOME
// contém qualquer uma das palavras, OU quando a MARCA dele é uma das marcas
// que não são pod (seda, filtro, isqueiro não têm palavra comum no nome, mas
// estão todos em Tabacaria/Complementos). Marca vazia: vale só a lista.
// ---------------------------------------------------------------------------

const MARCAS_NAO_PODS = ['tabacaria', 'complementos', 'complemento'];

// Rede de segurança pro config fora do ar: sem isso o /estoque voltaria a
// somar tudo junto, calado, que é exatamente o problema que estamos tirando.
const NAO_PODS_PADRAO = [
  'fini', 'kitkat', 'trident', 'stikadinho', 'essencia', 'blvk',
  'chocolate', 'bala', 'doce', 'pilha', 'carregador',
];

async function palavrasNaoPods() {
  const csv = await lerConfig('bot_nao_pods');
  const lista = csv.split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  return lista.length ? lista : NAO_PODS_PADRAO;
}

function ehAcompanhamento(modelo, palavras, marca) {
  const m = semAcento(String(marca || '')).toLowerCase().trim();
  if (m && MARCAS_NAO_PODS.includes(m)) return true;
  const nome = semAcento(String(modelo || '')).toLowerCase();
  return palavras.some(p => nome.includes(semAcento(p).toLowerCase()));
}

// Sabores de um modelo na ordem de quem precisa de atenção: zerado primeiro,
// depois o que está acabando, depois o resto. Ordenar por quantidade já dá
// exatamente isso — e o nome desempata pra lista não dançar entre chamadas.
function ordenarSabores(sabores) {
  return [...sabores].sort((a, b) => a.qtd - b.qtd || a.sabor.localeCompare(b.sabor, 'pt-BR'));
}

function iconeSabor(qtd) {
  if (qtd <= 0) return '❌ ';
  if (qtd === 1) return '⚠️ ';
  return '';
}

// Um bloco de texto por modelo. Blocos são a unidade da quebra em mensagens:
// modelo cortado no meio é ilegível.
function blocoModeloDetalhado(modelo, sabores) {
  const total = sabores.reduce((s, p) => s + p.qtd, 0);
  const linhas = [`📦 *${escapeMd(modelo)}* · ${total} un`];
  for (const p of ordenarSabores(sabores)) {
    linhas.push(`${iconeSabor(p.qtd)}${escapeMd(p.sabor)} · ${p.qtd}`);
  }
  return linhas.join('\n');
}

// Agrupa { modelo, sabor, qtd } por modelo, na ordem de maior total.
function porModeloOrdenado(produtos) {
  const mapa = new Map();
  for (const p of produtos) {
    const modelo = p.modelo || '(sem modelo)';
    if (!mapa.has(modelo)) mapa.set(modelo, []);
    mapa.get(modelo).push(p);
  }
  return [...mapa.entries()]
    .map(([modelo, sabores]) => ({
      modelo,
      sabores,
      marca: (sabores.find(x => x.marca) || {}).marca || '',
      total: sabores.reduce((s, x) => s + x.qtd, 0),
    }))
    .sort((a, b) => b.total - a.total || a.modelo.localeCompare(b.modelo, 'pt-BR'));
}

// Linha única dos acompanhamentos: eles não entram na conta de pods, mas some
// da tela também não pode — é estoque que alguém comprou.
function linhaAcompanhamentos(grupos) {
  if (!grupos.length) return null;
  const total = grupos.reduce((s, g) => s + g.total, 0);
  const itens = grupos.map(g => `${escapeMd(g.modelo)} ${g.total}`).join(' · ');
  return `🍬 Acompanhamentos: ${itens} (total ${total})`;
}

async function handleEstoque(chatId, text, estoqueNome) {
  const detalhado = /(^|\s)(detalhad\S*|detalhe\S*)/i.test((text || '').trim().split(/\s+/).slice(1).join(' '));
  const de = estoqueNome ? ` — ${escapeMd(String(estoqueNome))}` : '';

  const produtos = await readEstoque(estoqueNome);
  if (!produtos.length) { await sendTelegram(chatId, '📦 Estoque vazio.'); return; }

  const palavras = await palavrasNaoPods();
  const grupos = porModeloOrdenado(produtos);
  const pods = grupos.filter(g => !ehAcompanhamento(g.modelo, palavras, g.marca));
  const acomp = grupos.filter(g => ehAcompanhamento(g.modelo, palavras, g.marca));
  const totalPods = pods.reduce((s, g) => s + g.total, 0);

  if (!detalhado) {
    const linhas = [`📦 *Estoque atual${de}* (por modelo)`, ''];
    for (const g of pods) {
      const ico = g.total <= 0 ? '🔴' : g.total <= 5 ? '🟡' : '🟢';
      linhas.push(`${ico} *${escapeMd(g.modelo)}*: ${g.total}`);
    }
    if (!pods.length) linhas.push('_Nenhum pod em estoque._');
    linhas.push('', `🧮 Total de pods: *${totalPods}*`);
    const acompLinha = linhaAcompanhamentos(acomp);
    if (acompLinha) linhas.push('', acompLinha);
    for (const parte of splitMessage(linhas.join('\n'))) await sendTelegram(chatId, parte);
    return;
  }

  const blocos = [`📦 *Estoque detalhado${de}* · ${totalPods} pods`, ...pods.map(g => blocoModeloDetalhado(g.modelo, g.sabores))];
  if (acomp.length) {
    const totalAcomp = acomp.reduce((s, g) => s + g.total, 0);
    blocos.push(`🍬 *Acompanhamentos* · ${totalAcomp} un`);
    blocos.push(...acomp.map(g => blocoModeloDetalhado(g.modelo, g.sabores)));
  }
  for (const parte of dividirBlocos(blocos)) await sendTelegram(chatId, parte);
}

async function handleZerados(chatId, estoqueNome) {
  const produtos = (await readEstoque(estoqueNome)).filter(p => p.qtd <= 0);
  if (!produtos.length) { await sendTelegram(chatId, '🟢 Nenhum produto zerado.'); return; }
  const linhas = [`🔴 *Produtos zerados${estoqueNome ? ` — ${escapeMd(String(estoqueNome))}` : ''}*`, ''];
  for (const p of produtos) linhas.push(`• ${p.modelo} – ${p.sabor}`);
  await sendTelegram(chatId, linhas.join('\n'));
}

async function handleBaixo(chatId, estoqueNome) {
  const produtos = (await readEstoque(estoqueNome)).filter(p => p.qtd === 1);
  if (!produtos.length) { await sendTelegram(chatId, '🟢 Nenhum produto com estoque baixo.'); return; }
  const linhas = [`🟡 *Estoque baixo (=1)${estoqueNome ? ` — ${escapeMd(String(estoqueNome))}` : ''}*`, ''];
  for (const p of produtos) linhas.push(`• ${p.modelo} – ${p.sabor}`);
  await sendTelegram(chatId, linhas.join('\n'));
}

async function handleRelatorio(chatId) {
  const produtos = await readEstoque();
  const total = produtos.reduce((s, p) => s + p.qtd, 0);
  const zerados = produtos.filter(p => p.qtd <= 0).length;
  const baixo = produtos.filter(p => p.qtd === 1).length;
  const ok = produtos.filter(p => p.qtd > 1).length;
  const modelos = new Set(produtos.map(p => p.modelo)).size;
  const linhas = [
    '📊 *Relatório de estoque*',
    '',
    `📦 Itens cadastrados: *${produtos.length}*`,
    `🏷️ Modelos distintos: *${modelos}*`,
    `🟢 Em estoque (>1): *${ok}*`,
    `🟡 Estoque baixo (=1): *${baixo}*`,
    `🔴 Zerados: *${zerados}*`,
    `🧮 Total de unidades: *${total}*`,
  ];
  await sendTelegram(chatId, linhas.join('\n'));
}

// Reposição: quanto ENTROU por modelo nos últimos 30 min (RPC bot_resumo_reposicao).
// Só leitura. O retorno já vem ordenado por total desc.
// Estoque dividido: as entradas dos últimos 30 min, separadas por estoque.
async function handleReposicaoDividida(chatId) {
  const dados = await callRpc('bot_resumo_reposicao_estoques', { p_token: BOT_SYNC_TOKEN, p_minutos: 30 });
  const itens = Array.isArray(dados) ? dados : [];
  if (!itens.length) { await sendTelegram(chatId, 'Nenhuma reposição nos últimos 30 minutos.'); return; }
  const porEstoque = new Map();
  for (const it of itens) {
    const k = String(it.estoque || '?');
    if (!porEstoque.has(k)) porEstoque.set(k, []);
    porEstoque.get(k).push(it);
  }
  const linhas = ['📦 *REPOSIÇÃO (últimos 30 min)*'];
  let totalGeral = 0;
  for (const [nome, lista] of porEstoque) {
    const sub = lista.reduce((a, it) => a + (Number(it.total) || 0), 0);
    totalGeral += sub;
    linhas.push('', `*${nome === '?' ? 'Sem estoque definido' : `Estoque do ${escapeMd(nome)}`}: +${sub}*`);
    for (const it of lista) linhas.push(`- ${escapeMd(String(it.modelo || '').replace(/\s*\(.*?\)\s*$/, ''))}: +${it.total}`);
  }
  linhas.push('', `*Total geral: +${totalGeral} unidades*`);
  for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(chatId, p);
}

// Estoque dividido, grupo de reposição: os dois estoques lado a lado e o total.
async function handleEstoqueDividido(chatId, text, est) {
  const detalhado = /(^|\s)(detalhad\S*|detalhe\S*)/i.test((text || '').trim().split(/\s+/).slice(1).join(' '));
  const nomes = est.estoques.map(e => e.nome);
  const listas = await Promise.all(nomes.map(n => readEstoque(n)));
  const mapa = new Map(); // modelo -> { marca, sabores: Map(sabor -> [qtd por estoque]) }
  listas.forEach((produtos, i) => {
    for (const p of produtos) {
      const modelo = p.modelo || '(sem modelo)';
      if (!mapa.has(modelo)) mapa.set(modelo, { marca: p.marca || '', sabores: new Map() });
      const m = mapa.get(modelo);
      if (!m.marca && p.marca) m.marca = p.marca;
      if (!m.sabores.has(p.sabor)) m.sabores.set(p.sabor, nomes.map(() => 0));
      m.sabores.get(p.sabor)[i] += p.qtd;
    }
  });
  const palavras = await palavrasNaoPods();
  const grupos = [...mapa.entries()].map(([modelo, m]) => {
    const por = nomes.map((_, i) => [...m.sabores.values()].reduce((a, q) => a + q[i], 0));
    return { modelo, marca: m.marca, sabores: m.sabores, por, total: por.reduce((a, b) => a + b, 0) };
  }).filter(g => g.total > 0).sort((a, b) => b.total - a.total || a.modelo.localeCompare(b.modelo, 'pt-BR'));
  if (!grupos.length) { await sendTelegram(chatId, '📦 Estoque vazio.'); return; }
  const pods = grupos.filter(g => !ehAcompanhamento(g.modelo, palavras, g.marca));
  const acomp = grupos.filter(g => ehAcompanhamento(g.modelo, palavras, g.marca));
  const soma = (lista) => nomes.map((_, i) => lista.reduce((a, g) => a + g.por[i], 0));
  const lado = (por) => nomes.map((n, i) => `${escapeMd(n)} ${por[i]}`).join(' · ');
  const totais = soma(pods);
  const totalPods = totais.reduce((a, b) => a + b, 0);
  const blocos = [`📦 *Estoque ${detalhado ? 'detalhado ' : ''}por vendedor*\n${lado(totais)} · total *${totalPods}* pods`];
  const blocoGrupo = (g) => {
    const l = [`*${escapeMd(g.modelo)}*: ${lado(g.por)} · total ${g.total}`];
    if (detalhado) {
      for (const [sabor, q] of [...g.sabores.entries()].sort((a, b) => a[0].localeCompare(b[0], 'pt-BR'))) {
        if (q.reduce((a, b) => a + b, 0) > 0) l.push(`   • ${escapeMd(sabor)}: ${q.join(' · ')}`);
      }
    }
    return l.join('\n');
  };
  if (detalhado) blocos.push(`_Em cada sabor: ${nomes.map(escapeMd).join(' · ')}_`);
  blocos.push(...pods.map(blocoGrupo));
  if (acomp.length) {
    const ta = soma(acomp);
    blocos.push(`🍬 *Acompanhamentos*: ${lado(ta)} · total ${ta.reduce((a, b) => a + b, 0)}`);
    if (detalhado) blocos.push(...acomp.map(blocoGrupo));
  }
  for (const parte of dividirBlocos(blocos)) await sendTelegram(chatId, parte);
}

async function handleReposicao(chatId) {
  if ((await estadoEstoque()).dividido) return handleReposicaoDividida(chatId);
  const dados = await callRpc('bot_resumo_reposicao', { p_token: BOT_SYNC_TOKEN, p_minutos: 30 });
  const itens = Array.isArray(dados) ? dados : [];
  if (!itens.length) {
    await sendTelegram(chatId, 'Nenhuma reposição nos últimos 30 minutos.');
    return;
  }
  const linhas = ['📦 *REPOSIÇÃO (últimos 30 min)*', ''];
  let totalGeral = 0;
  for (const it of itens) {
    // exibição sem o sufixo entre parênteses (só aqui; outros comandos mantêm o nome completo)
    const modelo = (it.modelo || '').replace(/\s*\(.*?\)\s*$/, '');
    linhas.push(`- ${escapeMd(modelo)}: +${it.total}`);
    totalGeral += Number(it.total) || 0;
  }
  linhas.push('', `*Total geral: +${totalGeral} unidades*`);
  await sendTelegram(chatId, linhas.join('\n'));
}

// Número em formato brasileiro (vírgula decimal).
function fmtBR(n, dec = 2) {
  return Number(n ?? 0).toLocaleString('pt-BR', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });
}

// Dinheiro para o texto do grupo: inteiro sai sem centavos ("R$ 25"), quebrado
// sai no formato BR ("R$ 18,50").
function fmtValor(n) {
  const v = Number(n) || 0;
  return Number.isInteger(v) ? String(v) : fmtBR(v);
}

// Busca os dados da RPC bot_comissao. Nunca lança: erro vira null.
// `mes` é o período ("01/10 → 31/10"); `fecha_hoje` = último dia do período.
// O bot NÃO sabe onde o ciclo começa ou termina: quem decide é a RPC (era
// 21 → 20, virou mês cheio a partir de outubro/2026). Nada aqui tem dia fixo.
// `meta` (opcional) vira p_meta: com ele a resposta depende de QUEM pergunta
// (vendedor ligado, não ligado ou sócio — ver formatComissaoPorQuem). Sem ele,
// vem o resumo do time no formato antigo (relatório, /geral, fechamento).
async function dadosComissao(pMes, meta) {
  try {
    const body = { p_token: BOT_SYNC_TOKEN };
    if (pMes) body.p_mes = pMes;
    if (meta) body.p_meta = meta;
    const d = await callRpc('bot_comissao', body);
    return d && d.ok !== false ? d : null;
  } catch (err) {
    console.error('comissao:', err.message);
    return null;
  }
}

// Formato padrão (usado pelo /comissao e pelo relatório em dias normais).
// Quebra varejo/atacado. Devolve null quando não houve atacado no ciclo — aí
// o extrato fica no formato de sempre, sem linha de "0 atacado" pra ler.
//
// O TOTAL exibido é sempre o `comissao` da RPC, nunca a soma feita aqui: as
// duas linhas são só a memória de cálculo, e quem decide quanto o Rod recebe
// é o banco.
function linhasQuebraAtacado(d) {
  const atacado = Number(d.unidades_atacado) || 0;
  if (!atacado) return null;
  const varejo = Number(d.unidades_varejo) || 0;
  const taxa = Number(d.taxa_atual) || 0;
  const valorAtacado = Number(d.valor_atacado) || 0;
  return [
    `Unidades: *${d.unidades_mes ?? 0}* (${varejo} varejo + ${atacado} atacado)`,
    `Varejo: ${varejo} × R$ ${fmtBR(taxa)} = R$ ${fmtBR(varejo * taxa)}`,
    `Atacado: ${atacado} × R$ ${fmtBR(valorAtacado)} = R$ ${fmtBR(atacado * valorAtacado)}`,
  ];
}

function formatComissao(d, refISO, pods = []) {
  const quebra = linhasQuebraAtacado(d);
  const linhas = [
    `📊 *Comissão — ${escapeMd(String(d.mes ?? ''))}*`,
    `Hoje: *${d.unidades_hoje ?? 0}* produtos`,
    ...(quebra || [
      `Acumulado: *${d.unidades_mes ?? 0}* produtos`,
      `Faixa atual: R$ ${fmtBR(d.taxa_atual)}/produto`,
    ]),
    `💰 Comissão: *R$ ${fmtBR(d.comissao)}*`,
  ];
  if (d.faltam_para_proxima == null) {
    linhas.push('🏆 Faixa máxima atingida!');
  } else {
    linhas.push(`🎯 Faltam *${d.faltam_para_proxima}* p/ faixa de R$ ${fmtBR(d.proxima_taxa)}`);
  }
  linhas.push(...blocoPods(pods), ...blocoRitmo(d, refISO));
  return linhas.join('\n');
}

// Bloco "📈 Ritmo do mês" no fim da mensagem de comissão. Só LÊ os números da
// bot_comissao: os pods já vêm só com o que conta para a comissão, então
// tabacaria, consignado e pod do mês ficam de fora sem filtro nenhum aqui. A
// faixa também é a do banco: pods da equipe + faltam_para_proxima.
// Sem bloco fora do período (ex.: consulta de um mês passado): "dia X de Y" só
// faz sentido dentro do mês que a resposta descreve.
function blocoRitmo(d, refISO = hojeISO()) {
  const periodo = periodoDoCiclo(d, refISO);
  if (!periodo) return [];
  const hoje = new Date(`${refISO}T00:00:00Z`);
  if (hoje < periodo.inicio || hoje > periodo.fim) return [];

  const totalDias = diasEntre(periodo.inicio, periodo.fim);
  const diaAtual = diasEntre(periodo.inicio, hoje);
  const media = pods => fmtBR((Number(pods) || 0) / diaAtual, 1);

  // Pessoal e restrito trazem a equipe em time_*; nos demais, unidades_mes já é
  // da equipe.
  const podsEquipe = Number((d.pessoal || d.restrito) ? d.time_unidades_mes : d.unidades_mes) || 0;

  const linhas = ['', `📈 *Ritmo do mês* (dia ${diaAtual} de ${totalDias})`];
  if (d.pessoal) {
    linhas.push(`${escapeMd(String(d.vendedor ?? ''))}: ${media(d.unidades_mes)} pods/dia`);
  } else if (Array.isArray(d.vendedores)) {
    for (const v of d.vendedores) {
      linhas.push(`${escapeMd(String(v.nome ?? '?'))}: ${media(v.unidades_mes)} pods/dia`);
    }
  }
  linhas.push(`Equipe: ${media(podsEquipe)} pods/dia`);
  linhas.push(`No ritmo atual, a equipe fecha o mês com ~${Math.round(podsEquipe / diaAtual * totalDias)} pods`);

  if (d.faltam_para_proxima == null) {
    linhas.push('🔥 Equipe na faixa máxima');
  } else {
    const faltam = Number(d.faltam_para_proxima) || 0;
    const diasRestantes = totalDias - diaAtual + 1; // contando hoje
    linhas.push(
      `🎯 Para a próxima faixa (${podsEquipe + faltam} pods): faltam ${faltam}, ou ${fmtBR(faltam / diasRestantes, 1)} pods/dia até o fim do mês`);
  }
  return linhas;
}

// Linha de "quanto falta" — é sempre do TIME: a faixa sai do total de pods
// de todos os vendedores, não dos de quem pergunta.
function linhaFaltamTime(d) {
  return d.faltam_para_proxima == null
    ? '🏆 Time na faixa máxima'
    : `🎯 Faltam ${d.faltam_para_proxima} pods do time para R$ ${fmtBR(d.proxima_taxa)} por pod`;
}

// Resposta de sócio: só ela traz `vendedores`. É o que libera /geral,
// /fechamento e /refazerfechamento — quem é sócio quem diz é o banco.
function ehSocio(d) {
  return !!d && Array.isArray(d.vendedores);
}

const SO_SOCIOS = 'Esse comando é só para os sócios.';

// Uma linha por vendedor + os pods que ficaram sem dono.
function linhasVendedores(d) {
  const linhas = (d.vendedores || []).map(v =>
    `• ${escapeMd(String(v.nome ?? '?'))}: ${v.unidades_mes ?? 0} pods · R$ ${fmtBR(v.comissao)}`);
  const semVendedor = Number(d.sem_vendedor_unidades) || 0;
  if (semVendedor > 0) linhas.push(`⚠️ ${semVendedor} pods sem vendedor (definir no sistema)`);
  return linhas;
}

// /comissao com p_meta: o formato depende de quem pergunta. Salário fixo
// nunca aparece aqui (nem vem nessas respostas).
//   pessoal    -> vendedor ligado: os pods e a comissão DELE + o time
//   restrito   -> Telegram não ligado: aviso + só os números do time
//   vendedores -> sócio: resumo do time + uma linha por vendedor
// Sem nenhum dos três (resposta sem p_meta), cai no formato antigo.
function formatComissaoPorQuem(d, pods = []) {
  const mes = d.mes ? escapeMd(String(d.mes)) : '';
  if (d.pessoal) {
    const linhas = [
      `💰 *${escapeMd(String(d.vendedor ?? ''))}, sua comissão*${mes ? ` (${mes})` : ''}`,
      `Seus pods no mês: *${d.unidades_mes ?? 0}* (hoje: ${d.unidades_hoje ?? 0})`,
      `   varejo ${d.unidades_varejo ?? 0} · atacado ${d.unidades_atacado ?? 0}`,
      `Faixa atual: R$ ${fmtBR(d.taxa_atual)} por pod`,
      `Sua comissão: *R$ ${fmtBR(d.comissao)}*`,
      '',
      `👥 Time: ${d.time_unidades_mes ?? 0} pods no mês (hoje: ${d.time_unidades_hoje ?? 0})`,
      linhaFaltamTime(d),
    ];
    if (d.fecha_hoje) linhas.push('📅 O mês fecha hoje');
    // Como o resto desta resposta: só o que é do próprio vendedor.
    linhas.push(...blocoPods(pods.filter(p => p.vendedor === d.vendedor)), ...blocoRitmo(d));
    return linhas.join('\n');
  }
  if (d.restrito) {
    const linhas = [
      `📊 *Comissão*${mes ? ` — ${mes}` : ''}`,
      `⚠️ ${escapeMd(String(d.aviso || 'Seu Telegram não está ligado a nenhum vendedor. Mande /sou SeuNome.'))}`,
      '',
      `👥 Time: ${d.time_unidades_mes ?? 0} pods no mês (hoje: ${d.time_unidades_hoje ?? 0})`,
      `Faixa atual: R$ ${fmtBR(d.taxa_atual)} por pod`,
      linhaFaltamTime(d),
    ];
    if (d.fecha_hoje) linhas.push('📅 O mês fecha hoje');
    linhas.push(...blocoRitmo(d));
    return linhas.join('\n');
  }
  if (Array.isArray(d.vendedores)) {
    const linhas = [
      `📊 *Comissão do time*${mes ? ` — ${mes}` : ''}`,
      `Pods no mês: *${d.unidades_mes ?? 0}*${d.unidades_hoje != null ? ` (hoje: ${d.unidades_hoje})` : ''}`,
      `Faixa atual: R$ ${fmtBR(d.taxa_atual)} por pod`,
      `💰 Comissão total: *R$ ${fmtBR(d.comissao)}*`,
      linhaFaltamTime(d),
      '',
    ];
    linhas.push(...linhasVendedores(d));
    if (d.fecha_hoje) linhas.push('', '📅 O mês fecha hoje');
    linhas.push(...blocoPods(pods), ...blocoRitmo(d));
    return linhas.join('\n');
  }
  return formatComissao(d, undefined, pods);
}

// Texto do /comissao: a resposta é a de QUEM pergunta (`from`).
async function textoComissao(from, chatId) {
  const d = await dadosComissao(null, metaUsuario(from));
  if (!d) return '⚠️ Erro ao consultar comissão.';
  const pods = d.restrito ? [] : await dadosPodDoMes();
  // Grupo de VENDAS é lido por todos: valor por vendedor não sai lá (mesma
  // regra do fechamento). O detalhe fica pro privado/faturamento.
  if ((await ehChatDeVendas(chatId)) && !d.pessoal && Array.isArray(d.vendedores)) return formatComissao(d, undefined, pods);
  return formatComissaoPorQuem(d, pods);
}

// Bloco do resumo diário: no último dia do período (fecha_hoje=true) vira
// cabeçalho de FECHAMENTO; nos demais dias é o formato padrão. Vai pro grupo
// de VENDAS, então é sem p_meta: só o time, sem valor por vendedor nem acerto.
// `dia` (ISO) é o dia que o resumo fecha. O resumo roda às 3h, quando o dia
// novo já começou: sem ele a RPC contaria o dia que mal começou.
async function textoComissaoRelatorio(dia) {
  const d = await dadosComissao(dia);
  if (!d) return '⚠️ Erro ao consultar comissão.';
  const pods = await dadosPodDoMes(dia);
  // No fechamento, os pods do mês todo; no resumo de um dia, só os daquele dia.
  if (d.fecha_hoje) return montarFechamentoTime(d, { pods });
  return formatComissao(d, dia, pods.filter(p => p.dia === dia));
}

// Acerto do ciclo: dinheiro em mãos do Rod − (comissão do Rod + despesas).
//   positivo -> sobra dinheiro da loja com o Rod: ele repassa a diferença.
//   negativo -> a loja ainda deve: paga a diferença ao Rod.
// (Convenção do sistema; trocar o sinal é trocar estas duas linhas.)
function linhaAcerto(dinheiro, aPagar) {
  const acerto = Number(dinheiro) - Number(aPagar);
  if (Math.abs(acerto) < 0.005) return '⚖️ Acerto: *zerado* (nada a repassar)';
  return acerto > 0
    ? `⚖️ Acerto: *Rod repassa R$ ${fmtBR(acerto)}* no fechamento`
    : `⚖️ Acerto: *Loja paga R$ ${fmtBR(-acerto)} ao Rod*`;
}

// ---------------------------------------------------------------------------
// Fechamento
//
// Salário fixo e folha NÃO aparecem em mensagem nenhuma do bot: vivem só no
// sistema (tela Equipe). O acerto do Rod sai sem o fixo e a linha
// LINHA_FIXO_SISTEMA manda conferir lá.
//
// O período vem da bot_comissao em `mes` ("01/10 → 31/10"): o bot continua
// sem dia de ciclo fixo no código.
// ---------------------------------------------------------------------------

const LINHA_FIXO_SISTEMA = '📌 Fixo e folha: ver no sistema, tela Equipe';

// "21/09 → 30/09" (com ou sem ano) -> { inicio: Date, fim: Date } em UTC puro
// (só data). O ano, quando não vem, é o de `refISO`; se o início tem mês
// maior que o fim (dez → jan), o início é do ano anterior. Null se não casar.
function periodoDoCiclo(mes, refISO = hojeISO()) {
  // Retorno da RPC com as datas separadas ({ ciclo_inicio, ciclo_fim } ou
  // { inicio, fim }, ISO): vale mais que o rótulo, que é texto pra gente ler.
  if (mes && typeof mes === 'object') {
    const ini = mes.ciclo_inicio || mes.inicio;
    const fim = mes.ciclo_fim || mes.fim;
    const iso = x => /^\d{4}-\d{2}-\d{2}/.test(String(x || '')) ? new Date(`${String(x).slice(0, 10)}T00:00:00Z`) : null;
    const pi = iso(ini), pf = iso(fim);
    if (pi && pf && pf >= pi) return { inicio: pi, fim: pf };
    return periodoDoCiclo(mes.mes, refISO);
  }
  const m = String(mes || '').match(
    /(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\s*(?:→|->|a|até|-)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?/);
  if (!m) return null;
  const anoRef = parseInt(String(refISO).slice(0, 4), 10);
  const [di, mi, df, mf] = [m[1], m[2], m[4], m[5]].map(x => parseInt(x, 10));
  const anoFim = m[6] ? parseInt(m[6], 10) : anoRef;
  const anoIni = m[3] ? parseInt(m[3], 10) : (mi > mf ? anoFim - 1 : anoFim);
  const inicio = new Date(Date.UTC(anoIni, mi - 1, di));
  const fim = new Date(Date.UTC(anoFim, mf - 1, df));
  if (Number.isNaN(inicio.getTime()) || Number.isNaN(fim.getTime()) || fim < inicio) return null;
  return { inicio, fim };
}

function diasEntre(a, b) {
  return Math.round((b - a) / 864e5) + 1; // inclusivo
}

// Pods, faixa e comissão do TIME (com a quebra varejo/atacado quando houver).
function linhasComissaoTime(d, { rotuloTotal = 'Total', rotuloFaixa = 'Faixa final' } = {}) {
  return [
    ...(linhasQuebraAtacado(d) || [
      `${rotuloTotal}: *${d.unidades_mes ?? 0}* produtos`,
      `${rotuloFaixa}: R$ ${fmtBR(d.taxa_atual)}/produto`,
    ]),
    `💰 Comissão do time: *R$ ${fmtBR(d.comissao)}*`,
  ];
}

// Comissão do Rod = a linha DELE em `vendedores`. É ela, e não a do time, que
// entra no acerto: dinheiro em mãos e despesas são só do Rod — com dois
// vendedores, a comissão do Gabriel não sai do caixa do Rod.
function comissaoRod(d) {
  const v = (d.vendedores || []).find(x => /^rod/i.test(String(x.nome || '').trim()));
  return v ? Number(v.comissao) || 0 : null;
}

// Despesas, dinheiro em mãos e acerto do Rod (painéis de sócio).
// `desp`/`dinh` null = a RPC falhou: o total NÃO é somado e o texto avisa,
// porque um total silenciosamente menor viraria pagamento errado.
function linhasAcertoRod(d, desp, dinh, { detalharDespesas = false, ateAgora = false } = {}) {
  const linhas = [];
  let despesas = null;
  if (!desp) {
    linhas.push('⚠️ _Não consegui somar as entregas/despesas do Rod — confira antes de pagar._');
  } else {
    despesas = Number(desp.total) || 0;
    linhas.push(`🛵 Entregas/despesas Rod: R$ ${fmtBR(despesas)}`);
    if (detalharDespesas) {
      for (const [tipo, valor] of despesasPorTipo(desp.itens)) linhas.push(`   • ${escapeMd(tipo)}: R$ ${fmtBR(valor)}`);
    }
  }
  const comRod = comissaoRod(d);
  let aPagar = null;
  if (comRod == null) {
    linhas.push('⚠️ _Não achei o Rodrigo entre os vendedores — acerto não calculado._');
  } else if (despesas != null) {
    aPagar = comRod + despesas;
    linhas.push(`🧾 *A pagar ao Rod${ateAgora ? ' até agora' : ''}: R$ ${fmtBR(aPagar)}* (comissão dele + despesas)`);
  }
  if (!dinh) {
    linhas.push('⚠️ _Não consegui somar o dinheiro em mãos do Rod — confira antes de acertar._');
  } else {
    const dinheiro = Number(dinh.total) || 0;
    linhas.push(`💵 Dinheiro em mãos (Rod): R$ ${fmtBR(dinheiro)}`);
    if (aPagar != null) linhas.push(linhaAcerto(dinheiro, aPagar));
  }
  linhas.push(LINHA_FIXO_SISTEMA);
  return linhas;
}

// Fechamento do grupo de VENDAS (automático e a correção publicada pelo
// /refazerfechamento): só o time. `opts` troca título/rodapé.
function montarFechamentoTime(d, opts = {}) {
  return [
    opts.titulo || `🔒 *FECHAMENTO DO PERÍODO ${escapeMd(String(d.mes ?? ''))}*`,
    ...linhasComissaoTime(d),
    ...linhasPods(opts.pods),
    opts.rodape || '_(o novo período já começou)_',
  ].join('\n');
}

// Fechamento completo, só para sócio (em privado): time, uma linha por
// vendedor e o acerto do Rod.
function montarFechamentoSocio(d, desp, dinh, opts = {}) {
  const linhas = [
    opts.titulo || `🔒 *FECHAMENTO DO PERÍODO ${escapeMd(String(d.mes ?? ''))}*`,
    ...linhasComissaoTime(d),
    ...linhasVendedores(d),
    ...linhasPods(opts.pods),
    '',
    ...linhasAcertoRod(d, desp, dinh),
  ];
  if (opts.rodape) linhas.push(opts.rodape);
  return linhas.join('\n');
}

// ---------------------------------------------------------------------------
// Registros do Rod (despesa + dinheiro em mãos)
// "+25 ENTREGA" / "+100 DINHEIRO" no grupo → linha em despesas_rod (coluna
// `tipo`), amarrada ao ciclo vigente — que o banco define (bot_ciclo), não o bot.
// Persistido no banco, nunca em memória: o Render reinicia o processo a
// qualquer momento.
// ---------------------------------------------------------------------------

// Lê o acumulado do ciclo (RPC bot_despesas_rod). Nunca lança: erro vira null.
// `ref` (ISO YYYY-MM-DD) consulta o ciclo de outra data — usado ao refazer um
// fechamento passado. `tipo` = 'despesa' (padrão) ou 'dinheiro'.
async function dadosRegistrosRod(ref, tipo) {
  try {
    const body = { p_token: BOT_SYNC_TOKEN };
    // p_ref é timestamptz: "2026-09-30" puro vira meia-noite UTC = 21h do dia
    // 29 em São Paulo, o dia ERRADO. Meio-dia de SP cai no dia da loja certo.
    if (ref) body.p_ref = /^\d{4}-\d{2}-\d{2}$/.test(ref) ? `${ref}T12:00:00-03:00` : ref;
    if (tipo) body.p_tipo = tipo;
    const d = await callRpc('bot_despesas_rod', body);
    return d && d.ok !== false ? d : null;
  } catch (err) {
    console.error('despesas_rod:', err.message);
    return null;
  }
}

const USO_REGISTRO_ROD =
  'Uso: `+25 ENTREGA` (valor + palavra de despesa) ou `+100 DINHEIRO`. ' +
  'Pra estornar, o mesmo no negativo: `-25 ENTREGA`, `-50 DINHEIRO`.';

// Registra cada lançamento e responde com o acumulado do ciclo — é essa linha
// que dá visibilidade do total sem ninguém precisar somar na mão.
async function handleRegistrosRod(chatId, registros, meta, opts = {}) {
  const respostas = [];
  for (const d of registros) {
    if (d.invalid) {
      respostas.push(`❌ Não entendi \`${escapeMd(d.raw)}\`. ${USO_REGISTRO_ROD}`);
      continue;
    }
    let r = null;
    try {
      r = await callRpc('bot_despesa_rod_registrar', {
        p_token: BOT_SYNC_TOKEN,
        p_valor: d.valor,
        p_descricao: d.descricao,
        p_tipo: d.tipo,
        p_meta: meta || {},
      });
    } catch (err) {
      console.error('bot_despesa_rod_registrar:', err.message);
    }
    if (!r || r.ok === false) {
      respostas.push(`⚠️ Não consegui anotar \`${escapeMd(d.raw)}\`. Tente de novo em instantes.`);
      continue;
    }
    // `estorno` vem da RPC; se o Run novo ainda não estiver aplicado o campo
    // não vem, e o sinal que NÓS mandamos decide — nunca fica sem resposta.
    const estorno = r.estorno != null ? !!r.estorno : d.valor < 0;
    const total = `R$ ${fmtValor(r.total_ciclo)}`;
    const quanto = `R$ ${fmtValor(Math.abs(d.valor))}`;
    if (estorno) {
      respostas.push(
        d.tipo === 'dinheiro'
          ? `↩️ Estornado: ${quanto} de DINHEIRO — total em mãos no ciclo: ${total}`
          : `↩️ Estornado: ${quanto} de ${escapeMd(d.descricao)} — total do ciclo: ${total}`,
      );
    } else {
      respostas.push(
        d.tipo === 'dinheiro'
          ? `💵 Anotado: ${quanto} em DINHEIRO — total em mãos no ciclo: ${total}`
          : `📝 Anotado: ${quanto} ${escapeMd(d.descricao)} — total do ciclo: ${total}`,
      );
    }
  }
  // `devolver`: quem chamou junta estas linhas na confirmação única da venda.
  if (opts.devolver) return respostas;
  if (respostas.length) await sendTelegram(chatId, respostas.join('\n'));
}

const USO_DESCONTO = 'Uso: `+DESCONTO 20 cliente levou 5`, logo depois da venda.';

// +DESCONTO: liga o desconto à última baixa de quem mandou (o banco acha a
// baixa, grava quem, quanto e o motivo). Sai da falta do Saiu x entrou.
async function handleDescontos(chatId, itens, meta) {
  const respostas = [];
  for (const d of itens) {
    if (d.invalid) { respostas.push(`❌ Não entendi \`${escapeMd(d.raw)}\`. ${USO_DESCONTO}`); continue; }
    let r = null;
    try {
      r = await callRpc('bot_desconto_registrar', {
        p_token: BOT_SYNC_TOKEN, p_valor: d.valor, p_motivo: d.motivo, p_meta: meta || {},
      });
    } catch (err) {
      console.error('bot_desconto_registrar:', err.message);
    }
    if (r && r.ok) {
      respostas.push(`🏷️ Desconto de R$ ${fmtValor(r.desconto)} anotado na venda das ${escapeMd(r.hora)} ` +
        `(${escapeMd(r.descricao)}). A receber: R$ ${fmtValor(r.a_receber)}` +
        (d.motivo ? ` · ${escapeMd(d.motivo)}` : ''));
    } else if (r && r.erro === 'sem_baixa') {
      respostas.push('⚠️ Não achei venda sua nas últimas 12 horas para pôr o desconto. Lance a venda primeiro.');
    } else if (r && r.erro === 'maior') {
      respostas.push(`⚠️ O desconto (R$ ${fmtValor(d.valor)}) é maior que a venda das ${escapeMd(r.hora)} (R$ ${fmtValor(r.valor_baixa)}). Nada foi anotado.`);
    } else {
      respostas.push(`⚠️ Não consegui anotar \`${escapeMd(d.raw)}\`. Tente de novo em instantes.`);
    }
  }
  if (respostas.length) await sendTelegram(chatId, respostas.join('\n'));
}

// Cobrança no grupo: baixa com 60 min sem pagamento que bate. O banco devolve
// cada uma UMA vez só (já marca como cobrada), então reinício ou dois
// processos não repetem a mensagem — e pagamento que chega depois não gera nada.
function textoCobranca(it) {
  const quem = it.telegram_user_id
    ? `[@${escapeMd(String(it.vendedor || 'vendedor'))}](tg://user?id=${it.telegram_user_id})`
    : `@${escapeMd(String(it.vendedor || 'vendedor'))}`;
  const venda = `${escapeMd(String(it.descricao || 'venda'))}, R$ ${fmtValor(it.valor)}`;
  const situacao = it.status === 'parcial'
    ? `ainda está com R$ ${fmtValor(it.falta)} sem pagamento`
    : 'ainda está sem pagamento';
  return `${quem}, a venda das ${escapeMd(it.hora)} (${venda}) ${situacao}. Manda o comprovante, o +DINHEIRO ou o +DESCONTO.`;
}

async function enviarCobrancas() {
  let d = null;
  try {
    d = await callRpc('bot_cobrancas_pendentes', { p_token: BOT_SYNC_TOKEN });
  } catch (err) {
    console.error('bot_cobrancas_pendentes:', err.message);
    return;
  }
  if (!d || d.ok === false || !Array.isArray(d.itens)) return;
  for (const it of d.itens) {
    if (!it.chat) continue;
    try { await sendTelegram(it.chat, textoCobranca(it)); }
    catch (err) { console.error('cobrança:', err.message); }
  }
}

// Às 3h, só no grupo de faturamento (sócios): o que ficou sem pagamento no dia.
async function enviarSemPagamentoDia(dia = ontemISO()) {
  const grupo = await chatFaturamento();
  if (!grupo) return;
  let d = null;
  try {
    d = await callRpc('bot_sem_pagamento_dia', { p_token: BOT_SYNC_TOKEN, p_dia: dia });
  } catch (err) {
    console.error('bot_sem_pagamento_dia:', err.message);
    return;
  }
  if (!d || d.ok === false || !Array.isArray(d.itens)) return;
  const data = dia.split('-').reverse().slice(0, 2).join('/');
  if (!d.itens.length) {
    await sendTelegram(grupo, `✅ *Sem pagamento · ${data}*\nTodas as vendas do dia têm pagamento que bate.`);
    return;
  }
  const linhas = [`🔴 *Ficou sem pagamento · ${data}*`, ''];
  for (const it of d.itens) {
    linhas.push(`${escapeMd(it.hora)} · ${escapeMd(String(it.vendedor))} · ${escapeMd(String(it.descricao || ''))} · ` +
      `R$ ${fmtBR(it.valor)} (falta R$ ${fmtBR(it.falta)})`);
  }
  linhas.push('', `Total: *R$ ${fmtBR(d.total_falta)}* em ${d.itens.length} ${d.itens.length === 1 ? 'venda' : 'vendas'}`);
  await sendTelegram(grupo, linhas.join('\n'));
}

// Lista de lançamentos de um tipo no ciclo vigente (/despesas e /dinheiro).
async function handleListaRod(chatId, tipo) {
  const dinheiro = tipo === 'dinheiro';
  const d = await dadosRegistrosRod(null, tipo);
  if (!d) {
    await sendTelegram(chatId, dinheiro
      ? '⚠️ Erro ao consultar o dinheiro em mãos.'
      : '⚠️ Erro ao consultar as despesas do Rod.');
    return;
  }
  const itens = Array.isArray(d.itens) ? d.itens : [];
  const cabecalho = dinheiro
    ? `💵 *Dinheiro em mãos (Rod) — ${escapeMd(String(d.ciclo ?? ''))}*`
    : `🛵 *Entregas/despesas Rod — ${escapeMd(String(d.ciclo ?? ''))}*`;
  const linhas = [cabecalho, ''];
  if (!itens.length) {
    linhas.push('Nenhum lançamento neste ciclo.');
  } else {
    for (const it of itens) {
      const desc = escapeMd(String(it.descricao ?? '')).trim();
      linhas.push(`• ${escapeMd(String(it.data ?? ''))} — R$ ${fmtValor(it.valor)}${desc ? ' ' + desc : ''}`);
    }
    linhas.push('', dinheiro
      ? `*Total em mãos no ciclo: R$ ${fmtValor(d.total)}*`
      : `*Total do ciclo: R$ ${fmtValor(d.total)}*`);
  }
  await sendTelegram(chatId, linhas.join('\n'));
}

// /geral — painel do ciclo vigente, só de sócio: comissão do time e de cada
// vendedor, despesas, dinheiro e o acerto do Rod. Quem é sócio é o banco que
// diz (a resposta da bot_comissao com o p_meta de quem pediu traz
// `vendedores`). Se uma fonte falhar, o painel diz QUAL em vez de mostrar um
// número errado.
async function handleGeral(chatId, from) {
  const [com, desp, dinh] = await Promise.all([
    dadosComissao(null, metaUsuario(from)),
    dadosRegistrosRod(null, 'despesa'),
    dadosRegistrosRod(null, 'dinheiro'),
  ]);
  if (!com) { await sendTelegram(chatId, '⚠️ Erro ao consultar comissão.'); return; }
  if (!ehSocio(com)) { await sendTelegram(chatId, SO_SOCIOS); return; }

  const linhas = [
    `📋 *Geral — ${escapeMd(String(com.mes ?? ''))}*`,
    '',
    `Unidades: *${com.unidades_mes ?? 0}* · faixa R$ ${fmtBR(com.taxa_atual)}/un`,
    `💰 Comissão do time: *R$ ${fmtBR(com.comissao)}*`,
    ...linhasVendedores(com),
    '',
    ...linhasAcertoRod(com, desp, dinh),
  ];
  await sendTelegram(chatId, linhas.join('\n'));
}

// /fechamento — PARCIAL do ciclo vigente, no formato do fechamento, sem
// fechar nada (não grava, não publica em outro grupo). Só de sócio, como o
// /geral.
function despesasPorTipo(itens) {
  const mapa = new Map();
  for (const it of itens || []) {
    const tipo = (String(it.descricao ?? '').trim().split(/\s+/)[0] || 'OUTROS').toUpperCase();
    mapa.set(tipo, (mapa.get(tipo) || 0) + (Number(it.valor) || 0));
  }
  return [...mapa.entries()].sort((a, b) => b[1] - a[1]);
}

async function handleFechamentoParcial(chatId, from) {
  const [com, desp, dinh] = await Promise.all([
    dadosComissao(null, metaUsuario(from)),
    dadosRegistrosRod(null, 'despesa'),
    dadosRegistrosRod(null, 'dinheiro'),
  ]);
  if (!com) { await sendTelegram(chatId, '⚠️ Erro ao consultar comissão — não dá pra montar a parcial.'); return; }
  if (!ehSocio(com)) { await sendTelegram(chatId, SO_SOCIOS); return; }

  const linhas = [`⏳ *FECHAMENTO PARCIAL — ${escapeMd(String(com.mes ?? ''))}*`, '_Até agora. Nada foi fechado._'];
  const periodo = periodoDoCiclo(com);
  if (periodo) {
    const total = diasEntre(periodo.inicio, periodo.fim);
    const hoje = new Date(`${hojeISO()}T00:00:00Z`);
    const passados = Math.max(0, Math.min(total, diasEntre(periodo.inicio, hoje)));
    linhas.push(`📅 Dia ${passados} de ${total} do ciclo`);
  }
  linhas.push('');
  linhas.push(...linhasComissaoTime(com, { rotuloTotal: 'Pods até agora', rotuloFaixa: 'Faixa atual' }));
  linhas.push(...linhasVendedores(com));
  linhas.push(...linhasPods(await dadosPodDoMes()));
  linhas.push('');
  linhas.push(...linhasAcertoRod(com, desp, dinh, { detalharDespesas: true, ateAgora: true }));
  linhas.push('', '_Parcial: os números ainda mudam até o fechamento das 3h depois do último dia._');
  await sendTelegram(chatId, linhas.join('\n'));
}

async function handleComissao(chatId, from) {
  await sendTelegram(chatId, await textoComissao(from, chatId));
}

// /sou Nome — liga o Telegram de quem mandou ao vendedor com esse nome. Daí
// em diante as baixas dele contam para a comissão DELE. Quem confere o nome
// (e diz quais existem) é a bot_vincular_vendedor.
async function handleSou(chatId, text, from) {
  const nome = (text || '').replace(/^\/sou(@\S+)?/i, '').trim();
  if (!nome) { await sendTelegram(chatId, 'Uso: `/sou SeuNome` (ex.: `/sou Gabriel`)'); return; }

  let d = null;
  try {
    d = await callRpc('bot_vincular_vendedor', { p_token: BOT_SYNC_TOKEN, p_nome: nome, p_meta: metaUsuario(from) });
  } catch (err) {
    console.error('bot_vincular_vendedor:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_vincular_vendedor` não existe no banco — falta rodar o SQL dos vendedores.'
      : '⚠️ Erro ao falar com o servidor. Tente de novo em instantes.');
    return;
  }

  if (!d || d.ok === false) {
    const linhas = [`⚠️ ${escapeMd(String((d && (d.erro || d.msg)) || 'Não consegui ligar seu Telegram.'))}`];
    const nomes = d && Array.isArray(d.nomes) ? d.nomes : [];
    if (nomes.length) linhas.push('', 'Nomes possíveis:', ...nomes.map(n => `• ${escapeMd(String(n))}`));
    await sendTelegram(chatId, linhas.join('\n'));
    return;
  }

  const quem = escapeMd(String(d.vendedor ?? d.nome ?? nome));
  let texto = `✅ Pronto, ${quem}! Suas baixas agora contam para a sua comissão.`;
  const passadas = Number(d.vendas_atribuidas) || 0;
  if (passadas > 0) texto += `\n(${passadas} vendas que você já tinha registrado foram passadas para você)`;
  await sendTelegram(chatId, texto);
}

// ---------------------------------------------------------------------------
// /refazerfechamento DD/MM — republica um fechamento com a janela corrigida.
// Existe porque o bot já anunciou no grupo um fechamento com o corte velho
// (dia 19): a correção tem que ser visível, não um segundo fechamento calado.
// A comissão não é armazenada — a RPC recalcula a partir das vendas —, então
// basta apontar a data de corte do ciclo. Só o dono.
// ---------------------------------------------------------------------------

// "20/08" ou "20/08/2026" -> "2026-08-20" (ano padrão = ano corrente em SP).
function parseDataComando(text) {
  const arg = (text || '').trim().split(/\s+/)[1];
  if (!arg) return null;
  const m = arg.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/);
  if (!m) return null;
  const dia = parseInt(m[1], 10);
  const mes = parseInt(m[2], 10);
  if (dia < 1 || dia > 31 || mes < 1 || mes > 12) return null;
  const anoCorrente = hojeISO().slice(0, 4);
  const ano = m[3] || anoCorrente;
  return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

async function handleRefazerFechamento(chatId, text, from) {
  const data = parseDataComando(text);
  if (!data) {
    await sendTelegram(chatId, 'Uso: /refazerfechamento 30/09 (data de corte do ciclo)');
    return;
  }

  const d = await dadosComissao(data, metaUsuario(from));
  if (!d) {
    await sendTelegram(chatId, '⚠️ Não consegui recalcular o fechamento dessa data.');
    return;
  }
  if (!ehSocio(d)) { await sendTelegram(chatId, SO_SOCIOS); return; }

  const [, mes, dia] = data.split('-');
  const titulo = `🔁 *FECHAMENTO CORRIGIDO — ${escapeMd(String(d.mes ?? ''))}*`;
  const pods = await dadosPodDoMes(data);
  // O grupo de vendas recebe o mesmo formato do fechamento automático: só o
  // time. O detalhe por vendedor e o acerto vão só pra quem pediu.
  await sendVendas(montarFechamentoTime(d, {
    titulo,
    pods,
    rodape: `_Novo corte: fim do dia ${dia}/${mes} (2h59 da madrugada seguinte). Substitui o fechamento anterior._`,
  }));
  if (!(await ehChatDeVendas(chatId))) {
    const detalhe = montarFechamentoSocio(d, await dadosRegistrosRod(data), await dadosRegistrosRod(data, 'dinheiro'), { titulo, pods });
    await sendTelegram(chatId, `${detalhe}\n\n✅ Correção (só o time) publicada no grupo de vendas.`);
  }
}

// ---------------------------------------------------------------------------
// Anulação de comissão
// Baixa que não é venda (troca, uso interno) não deve gerar comissão. As RPCs
// bot_anular_comissao / bot_desanular_comissao só marcam/desmarcam as últimas N
// unidades baixadas: o ESTOQUE não é tocado e /comissao já ignora as anuladas.
//
// QUEM PODE: /anular é de QUALQUER membro — anular só REDUZ a comissão do Rod,
// então o pior caso é ele se descontar sozinho. /desanular continua só do dono
// (ADMIN_USER_ID) porque AUMENTA a comissão, e isso fica na mão do Lucas.
// Todo /anular grava o autor no ajuste (bot_anular_comissao_autor) — auditoria
// simples de "quem apertou".
// ---------------------------------------------------------------------------

const ANULAR_MIN = 1;
const ANULAR_MAX = 50;

// Extrai o N de "/anular 10". null se faltar, não for número ou sair de 1..50.
function parseUnidadesComando(text) {
  const arg = (text || '').trim().split(/\s+/)[1];
  if (!arg || !/^\d+$/.test(arg)) return null;
  const n = parseInt(arg, 10);
  if (!n || n < ANULAR_MIN || n > ANULAR_MAX) return null;
  return n;
}

function ehDono(userId) {
  return String(userId ?? '') === ADMIN_USER_ID;
}

// Nome LEGÍVEL do autor: "Rodrigo Silva" ou "@rodrigo". String vazia quando o
// Telegram não mandou nenhum dos dois — de propósito: "(por 5984124812)" no
// grupo é ruído, não informação. O id não se perde, vai no meta do registro.
function nomeAutor(from) {
  if (!from) return '';
  const nome = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  if (nome) return nome;
  return from.username ? `@${from.username}` : '';
}

// p_meta de quem mandou a mensagem — é por ele que o banco sabe de QUAL
// vendedor é a baixa/ajuste/consulta. user_id SEMPRE texto: o banco compara
// com o id guardado como texto, e número não casa.
function metaUsuario(from) {
  const f = from || {};
  return {
    user_id: f.id != null ? String(f.id) : null,
    nome: [f.first_name, f.last_name].filter(Boolean).join(' ').trim() || null,
    username: f.username || null,
  };
}

// "/anular 2 Gabriel" -> "Gabriel"; null sem nome. O banco só aceita o nome
// de OUTRA pessoa quando quem mandou é sócio — o bot não decide isso.
function vendedorDoComando(text) {
  const nome = (text || '').trim().split(/\s+/).slice(2).join(' ').trim();
  return nome || null;
}

// Meta de um ajuste (/anular, /adicionar): quem mandou + o vendedor pedido.
function metaAjuste(from, text) {
  const meta = metaUsuario(from);
  const vendedor = vendedorDoComando(text);
  if (vendedor) meta.vendedor = vendedor;
  return meta;
}

// " de Gabriel" — quem recebeu o ajuste, segundo o banco. Se pediram outro
// nome e o banco lançou em quem mandou (não é sócio), diz isso.
function trechoVendedorAjuste(data, text) {
  const recebeu = data && data.vendedor;
  if (!recebeu) return { de: '', nota: '' };
  const pedido = vendedorDoComando(text);
  const nota = pedido && pedido.toLowerCase() !== String(recebeu).toLowerCase()
    ? `\n_Só sócio lança no nome de outro — o ajuste foi para ${escapeMd(String(recebeu))}._`
    : '';
  return { de: ` de ${escapeMd(String(recebeu))}`, nota };
}

// Erro de RPC que ainda não existe no banco (Run não aplicado). É o que separa
// "falta rodar o SQL" de "o servidor caiu" — no primeiro caso dá pra cair no
// fallback sem autor em vez de deixar o /anular quebrado.
function rpcAusente(mensagem) {
  return /HTTP 404|schema cache|Could not find the function|does not exist/i.test(mensagem || '');
}

// Chama a RPC de (des)anulação sem nunca lançar: devolve { ok, data, msg }.
// `meta` (opcional) vira p_meta — o registro de quem pediu a anulação.
async function chamarRpcComissao(fn, unidades, meta) {
  try {
    const body = { p_token: BOT_SYNC_TOKEN, p_unidades: unidades };
    if (meta) body.p_meta = meta;
    const data = await callRpc(fn, body);
    if (!data || data.ok === false) {
      const detalhe = data && (data.erro || data.msg || data.aviso);
      return { ok: false, msg: `⚠️ ${detalhe || 'Não foi possível concluir a operação.'}` };
    }
    return { ok: true, data };
  } catch (err) {
    console.error(`${fn}:`, err.message);
    return {
      ok: false,
      ausente: rpcAusente(err.message),
      msg: '⚠️ Erro ao falar com o servidor. Tente de novo em instantes.',
    };
  }
}

async function handleAnular(chatId, text, from) {
  const unidades = parseUnidadesComando(text);
  if (unidades == null) {
    await sendTelegram(chatId, `Uso: /anular 10 (${ANULAR_MIN} a ${ANULAR_MAX})`);
    return;
  }
  const autor = nomeAutor(from);
  const meta = metaAjuste(from, text);

  // Preferimos a versão que carimba o autor no ajuste. Se o Run dela ainda não
  // foi aplicado, a anulação AINDA ACONTECE pela RPC antiga — perder auditoria
  // é ruim, deixar o Rod sem conseguir anular venda errada é pior.
  let r = await chamarRpcComissao('bot_anular_comissao_autor', unidades, meta);
  if (!r.ok && r.ausente) {
    console.error('bot_anular_comissao_autor ausente — caindo na RPC sem autor');
    r = await chamarRpcComissao('bot_anular_comissao', unidades);
  }
  if (!r.ok) { await sendTelegram(chatId, r.msg); return; }

  // A RPC devolve { ok, unidades_anuladas, vendedor } — vendedor = quem levou
  // o desconto (a RPC antiga, sem autor, não manda).
  const porQuem = autor ? ` (por ${escapeMd(autor)})` : '';
  const { de, nota } = trechoVendedorAjuste(r.data, text);
  await sendTelegram(chatId, `✂️ ${r.data.unidades_anuladas ?? 0} unidade(s) descontada(s) da comissão${de}.${porQuem}${nota}`);
}

// Só o dono: adicionar AUMENTA a comissão, mesma regra do /desanular.
// Serve pra venda que entrou fora do bot ou ajuste manual a favor do Rod.
async function handleAdicionar(chatId, text, from) {
  if (!ehDono(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono pode adicionar comissão.');
    return;
  }
  const unidades = parseUnidadesComando(text);
  if (unidades == null) {
    await sendTelegram(chatId, `Uso: /adicionar 10 (${ANULAR_MIN} a ${ANULAR_MAX})`);
    return;
  }
  const autor = nomeAutor(from);
  const meta = metaAjuste(from, text);

  const r = await chamarRpcComissao('bot_adicionar_comissao', unidades, meta);
  if (!r.ok) { await sendTelegram(chatId, r.msg); return; }

  const porQuem = autor ? ` (por ${escapeMd(autor)})` : '';
  const { de, nota } = trechoVendedorAjuste(r.data, text);
  const partes = [
    `➕ ${r.data.unidades_adicionadas ?? unidades} unidade(s) adicionada(s) à comissão${de}.${porQuem}${nota}`,
  ];
  // Extrato logo abaixo: é onde se vê a adição já refletida. Sai do mesmo
  // bot_comissao que alimenta o /comissao, então os dois não têm como divergir.
  partes.push('', await textoComissao(from, chatId).then(t => t.startsWith('⚠️') ? '⚠️ _Adição registrada, mas não consegui puxar o extrato agora._' : t));
  await sendTelegram(chatId, partes.join('\n'));
}

// ---------------------------------------------------------------------------
// Atacado
// Venda de atacado paga valor fixo por unidade (integration_config
// .comissao_atacado_valor) em vez da taxa da faixa, mas as unidades CONTAM
// para o volume do ciclo. Quem faz essa conta é a bot_comissao; o papel do bot
// é só marcar a venda — a marca é a palavra "atacado" no `notes`.
//
// SEMPRE POR ID: a bot_marcar_atacado exige o sale_id. "A última venda" é uma
// mira que se move sozinha — entre registrar e marcar, outra venda entra e leva
// a marca no lugar da certa. O único lugar que ainda parte de "a última" é o
// /atacado (correção manual), e lá o id é ESCOLHIDO antes, confirmado pelo
// usuário, e só então disparado.
// ---------------------------------------------------------------------------

// Nunca lança. { ok, ja_marcada, unidades, quando, msg }.
async function marcarAtacado(saleId) {
  try {
    const d = await callRpc('bot_marcar_atacado', {
      p_token: BOT_SYNC_TOKEN, p_sale_id: saleId != null ? String(saleId) : null,
    });
    if (!d || d.ok === false) {
      return { ok: false, msg: (d && (d.erro || d.msg)) || 'Não consegui marcar a venda como atacado.' };
    }
    return { ok: true, ja_marcada: !!d.ja_marcada, unidades: d.unidades, quando: d.quando };
  } catch (err) {
    console.error('bot_marcar_atacado:', err.message);
    return {
      ok: false,
      msg: rpcAusente(err.message)
        ? 'A RPC `bot_marcar_atacado` não existe no banco — falta rodar o SQL do atacado.'
        : 'Erro ao falar com o servidor.',
    };
  }
}

// A RPC devolve `itens` já legível ("6x Elfbar 30000 Cherry"). O fallback pra
// unidades existe só pra uma venda sem item; nunca mostrar "undefined" no grupo.
function descricaoVenda(d) {
  const itens = d && d.itens;
  if (Array.isArray(itens) && itens.length) return itens.join(', ');
  if (typeof itens === 'string' && itens.trim()) return itens.trim();
  return `${d && d.unidades != null ? d.unidades : '?'} unidade(s)`;
}

// Candidato da correção manual: última venda do bot dentro da janela. Não marca
// nada — só diz qual é.
// A última baixa DESTE chat, com todas as linhas da mensagem: a mesma venda
// que o /meia pega. Assim /atacado e /meia valem juntos, em qualquer ordem.
async function ultimaVenda(chatId) {
  try {
    const d = await callRpc('bot_ultima_baixa', {
      p_token: BOT_SYNC_TOKEN, p_minutos: ATACADO_JANELA_MIN, p_chat: chatId != null ? String(chatId) : null,
    });
    if (!d || d.ok === false) {
      return { ok: false, msg: (d && (d.erro || d.msg)) || 'Não achei a última venda.' };
    }
    return { ok: true, ...d };
  } catch (err) {
    console.error('bot_ultima_baixa:', err.message);
    return {
      ok: false,
      msg: rpcAusente(err.message)
        ? 'A RPC `bot_ultima_baixa` não existe no banco — falta rodar o SQL do atacado.'
        : 'Erro ao falar com o servidor.',
    };
  }
}

// Quem pode corrigir: o dono e o Rodrigo. Sem ROD_USER_ID configurado só o
// dono passa — e a recusa mostra o id de quem tentou, que é justamente como o
// Lucas descobre o número do Rodrigo pra cadastrar no Render.
function podeMarcarAtacado(userId) {
  const id = String(userId ?? '');
  return ehDono(id) || (!!ROD_USER_ID && id === ROD_USER_ID);
}

// Janela da correção manual: "esqueci a palavra agora há pouco". Venda de
// ontem se corrige no sistema, não por um comando que aponta pro que estiver
// por último.
const ATACADO_JANELA_MIN = 30;

// Palavra de controle no COMEÇO de uma linha, com ou sem barra: "/atacado",
// "atacado", "/atacado@bot". Prefixo e não linha inteira de propósito — assim
// "/atacado -2 elfbar cherry" (tudo na mesma linha) também funciona, e
// "/atacado bom dia" não escorrega pro comando de correção.
// O \b impede casar com "atacadao"; e como exige começar em "atacado",
// "/desatacado" não casa.
const RE_CONTROLE_ATACADO = /^\/?atacado(@\S+)?\b[ \t]*/i;

// Separa a palavra de controle do resto da mensagem.
// -> { controle: bool, linhas: [...] } com as linhas já sem a palavra.
function separarControleAtacado(texto) {
  let controle = false;
  const linhas = [];
  for (const bruta of String(texto || '').split('\n')) {
    const linha = bruta.trim();
    if (!linha) continue;
    const m = linha.match(RE_CONTROLE_ATACADO);
    if (!m) { linhas.push(linha); continue; }
    controle = true;
    const resto = linha.slice(m[0].length).trim();
    if (resto) linhas.push(resto);
  }
  return { controle, linhas };
}

// Última marcação feita em cada chat, pro /desatacado saber o que desfazer.
// Guarda os IDs, não "a última venda" — desfazer também precisa de alvo fixo.
const ultimaMarcacao = new Map(); // chatKey -> { saleIds, texto, at }

// 10/12/2026: a marcação também fica no banco (bot_atacado_lembrar), para o
// /desatacado funcionar depois de o bot reiniciar. A memória é só reserva.
async function lembrarMarcacao(chatId, saleIds, texto, autorId) {
  const ids = (saleIds || []).filter(Boolean).map(String);
  if (!ids.length) return;
  const autor = autorId != null ? String(autorId) : null;
  ultimaMarcacao.set(String(chatId), { saleIds: ids, texto, at: Date.now(), autor });
  try {
    await callRpc('bot_atacado_lembrar', { p_token: BOT_SYNC_TOKEN, p_chat: String(chatId), p_sale_ids: ids, p_texto: String(texto || ''), p_autor: autor });
  } catch (err) {
    console.error('bot_atacado_lembrar:', err.message);
  }
}

// A última marcação deste chat: a do banco manda; se o banco não responder,
// vale a da memória.
async function marcacaoDoChat(chatId) {
  try {
    const d = await callRpc('bot_atacado_ultima', { p_token: BOT_SYNC_TOKEN, p_chat: String(chatId) });
    if (d && d.ok === true) {
      if (!d.tem) return null;
      return { saleIds: (d.sale_ids || []).map(String), texto: String(d.texto || ''), autor: d.autor != null ? String(d.autor) : null, fechada: !!d.fechada };
    }
  } catch (err) {
    console.error('bot_atacado_ultima:', err.message);
  }
  return ultimaMarcacao.get(String(chatId)) || null;
}

const AVISO_DESFAZER = 'Se não era essa, responda `/desatacado`.';

// Sem confirmação em duas etapas: marca direto e oferece o desfazer. Pedir
// "responda ok" no meio do expediente só fazia a correção morrer pela metade —
// e uma marcação errada tem volta, então travar antes custava mais que desfazer.
// Estoque dividido: cada vendedor marca atacado só nas vendas do PRÓPRIO grupo
// (o dono, em qualquer um). Sem a divisão vale a regra antiga (dono e Rodrigo).
async function podeAtacadoAqui(chatId, userId) {
  if (ehDono(userId)) return true;
  const est = await estadoEstoque();
  if (!est.dividido) return podeMarcarAtacado(userId);
  try {
    return (await callRpc('bot_dono_do_grupo', { p_token: BOT_SYNC_TOKEN, p_chat: String(chatId), p_user: String(userId ?? '') })) === true;
  } catch (err) {
    console.error('bot_dono_do_grupo:', err.message);
    return false;
  }
}

async function handleAtacado(chatId, from) {
  const userId = from && from.id;
  if (!(await podeAtacadoAqui(chatId, userId))) {
    await sendTelegram(chatId, (await estadoEstoque()).dividido
      ? '⛔ Cada vendedor marca atacado só nas vendas do próprio grupo.'
      : `⛔ Só o dono e o Rodrigo podem marcar atacado.\n_(seu id: \`${userId}\` — pra liberar, cadastre em ROD\\_USER\\_ID no Render)_`);
    return;
  }

  const venda = await ultimaVenda(chatId);
  if (!venda.ok) {
    await sendTelegram(chatId,
      `⚠️ ${venda.msg}\n_Pra lançar um pedido de atacado agora, mande \`/atacado\` e cole as linhas de baixa embaixo._`);
    return;
  }

  const texto = `${descricaoVenda(venda)} (${String(venda.quando ?? '')})`;
  const ids = (Array.isArray(venda.sale_ids) && venda.sale_ids.length ? venda.sale_ids : [venda.sale_id]).map(String);
  const notaMeia = venda.meia ? '\n🤝 _Está como meia comissão: metade do valor de atacado para cada um._' : '';
  if (venda.ja_marcada) {
    await lembrarMarcacao(chatId, ids, texto);
    await sendTelegram(chatId, `🏷️ A última venda já estava marcada como atacado: *${escapeMd(texto)}*.${notaMeia}\n${AVISO_DESFAZER}`);
    return;
  }

  for (const id of ids) {
    const marca = await marcarAtacado(id);
    if (!marca.ok) { await sendTelegram(chatId, `⚠️ ${marca.msg}`); return; }
  }

  await lembrarMarcacao(chatId, ids, texto);
  await sendTelegram(chatId, `🏷️ Marquei como atacado: *${escapeMd(texto)}*.${notaMeia}\n${AVISO_DESFAZER}`);
}

// /desatacado — tira a marca da última venda (ou vendas) que ESTE chat marcou.
async function handleDesatacado(chatId, from) {
  const userId = from && from.id;
  const m = await marcacaoDoChat(chatId);
  // Quem marcou (escreveu "atacado" na baixa) pode desfazer a própria marca.
  const autorDaMarca = m && m.autor && userId != null && m.autor === String(userId);
  if (!autorDaMarca && !(await podeAtacadoAqui(chatId, userId))) {
    await sendTelegram(chatId, '⛔ Só quem marcou, o dono e o vendedor do grupo podem desfazer a marca de atacado.');
    return;
  }
  if (!m) {
    await sendTelegram(chatId, '🤷 Não tenho marcação recente pra desfazer neste chat.');
    return;
  }
  if (m.fechada) {
    await sendTelegram(chatId, '⚠️ Essa venda é de um mês de comissão já fechado. Não dá para desfazer a marca pelo bot.');
    return;
  }

  const desfeitas = [];
  const falhas = [];
  for (const id of m.saleIds) {
    let d = null;
    try {
      d = await callRpc('bot_desmarcar_atacado', { p_token: BOT_SYNC_TOKEN, p_sale_id: String(id) });
    } catch (err) {
      console.error('bot_desmarcar_atacado:', err.message);
      falhas.push(rpcAusente(err.message)
        ? 'a RPC `bot_desmarcar_atacado` não existe no banco — falta rodar o SQL do atacado'
        : 'erro ao falar com o servidor');
      continue;
    }
    if (!d || d.ok === false) { falhas.push((d && (d.erro || d.msg)) || 'não consegui desfazer'); continue; }
    desfeitas.push(id);
  }

  if (desfeitas.length) {
    ultimaMarcacao.delete(String(chatId));
    try { await callRpc('bot_atacado_esquecer', { p_token: BOT_SYNC_TOKEN, p_chat: String(chatId) }); }
    catch (err) { console.error('bot_atacado_esquecer:', err.message); }
  }
  const linhas = [];
  if (desfeitas.length) {
    linhas.push(`↩️ Atacado desfeito: *${escapeMd(m.texto)}*.`,
      '✅ A venda *continua valendo*, não foi cancelada: só passou de atacado para varejo.',
      '_Para cancelar a venda, use /correção._');
  }
  for (const f of falhas) linhas.push(`⚠️ Não consegui desfazer: ${f}.`);
  await sendTelegram(chatId, linhas.join('\n'));
}

// Diagnóstico: qual commit está no ar e quais comandos ESTA versão conhece.
// Só o dono, pra não virar ruído nos grupos.
async function handleVersao(chatId, userId) {
  if (!ehDono(userId)) return;
  await sendTelegram(chatId, `🔖 *Versão no ar*\nCommit: \`${COMMIT}\`\nComandos: ${COMANDOS.join(' ')}`);
}

// Só o dono: desanular AUMENTA a comissão (ao contrário do /anular, liberado).
async function handleDesanular(chatId, text, userId) {
  if (!ehDono(userId)) { await sendTelegram(chatId, '⛔ Só o dono pode desanular comissão.'); return; }
  const unidades = parseUnidadesComando(text);
  if (unidades == null) {
    await sendTelegram(chatId, `Uso: /desanular 10 (${ANULAR_MIN} a ${ANULAR_MAX})`);
    return;
  }
  const r = await chamarRpcComissao('bot_desanular_comissao', unidades);
  if (!r.ok) { await sendTelegram(chatId, r.msg); return; }

  const partes = [`↩️ ${r.data.unidades_reativadas ?? 0} unidade(s) de volta na comissão.`];
  if (r.data.aviso) partes.push(`⚠️ ${escapeMd(String(r.data.aviso))}`);
  await sendTelegram(chatId, partes.join('\n'));
}

// ---------------------------------------------------------------------------
// Relatório semanal (domingo 14:00 no grupo de VENDAS, ou /semana na hora).
//
// Todo o cálculo é da RPC bot_relatorio_semanal — que já soma as DUAS lojas e
// não devolve nada em R$. Aqui é só formatação: se um número aparecer neste
// bloco sem ter vindo da RPC, é bug.
//
// Seção vazia some inteira; a única exceção é PARADOS, que fala explicitamente
// que não há parado — "nenhum pod parado" é notícia boa, e sumir com a seção
// leria como "esqueci de calcular".
// ---------------------------------------------------------------------------

const SEMANA_TOP_MODELOS = 6;
const SEMANA_TOP_SABORES = 8;
const SEMANA_REPOR = 8;
const SEMANA_PARADOS = 6;
const SEMANA_PARADOS_EXTRA = 5;

// Domingo (0) às 14:00. Timezone vai no schedule, como nos outros crons.
const CRON_RELATORIO_SEMANAL = '0 14 * * 0';

// Comparação com a semana anterior: 🔥 vendeu mais, 📉 menos, ➡️ igual.
function setaTendencia(atual, anterior) {
  const a = Number(atual) || 0;
  const b = Number(anterior) || 0;
  if (a > b) return '🔥';
  if (a < b) return '📉';
  return '➡️';
}

async function dadosRelatorioSemanal() {
  try {
    const d = await callRpc('bot_relatorio_semanal', { p_token: BOT_SYNC_TOKEN });
    return d && d.ok !== false ? d : null;
  } catch (err) {
    console.error('relatorio_semanal:', err.message);
    return null;
  }
}

function montarRelatorioSemanal(d) {
  const lista = v => (Array.isArray(v) ? v : []);
  const total = Number(d.total) || 0;
  const anterior = Number(d.total_anterior) || 0;

  const linhas = [
    `📊 *RELATÓRIO DA SEMANA (${escapeMd(String(d.periodo ?? ''))})*`,
    `*${total}* unidades vendidas (semana anterior: ${anterior}) ${setaTendencia(total, anterior)}`,
  ];

  const top = lista(d.top).slice(0, SEMANA_TOP_MODELOS);
  if (top.length) {
    linhas.push('', '🏆 *TOP MODELOS*');
    top.forEach((m, i) => {
      const qtd = Number(m.qtd) || 0;
      const estoque = Number(m.estoque) || 0;
      // ⚠️ só quando o estoque não cobre o que a semana vendeu.
      const alerta = estoque < qtd ? ' ⚠️' : '';
      linhas.push(
        `${i + 1}. ${escapeMd(String(m.modelo ?? ''))} — ${qtd} un (${Number(m.qtd_ant) || 0}) ` +
        `${setaTendencia(qtd, m.qtd_ant)} · estoque ${estoque}${alerta}`,
      );
      const sabores = lista(m.sabores)
        .map(s => `${escapeMd(String(s.sabor ?? ''))} ${Number(s.qtd) || 0}`)
        .join(' · ');
      if (sabores) linhas.push(`   ${sabores}`);
    });
  }

  const sabores = lista(d.top_sabores).slice(0, SEMANA_TOP_SABORES);
  if (sabores.length) {
    linhas.push('', '🍬 *TOP SABORES DA SEMANA*');
    sabores.forEach((s, i) => {
      linhas.push(
        `${i + 1}. ${escapeMd(String(s.sabor ?? ''))} — ${Number(s.qtd) || 0} un ` +
        `(${escapeMd(String(s.modelo ?? ''))})`,
      );
    });
  }

  const repor = lista(d.repor).slice(0, SEMANA_REPOR);
  if (repor.length) {
    linhas.push('', '⚠️ *REPOR* (vendeu mais do que tem)');
    for (const r of repor) {
      linhas.push(`· ${escapeMd(String(r.modelo ?? ''))} — vendeu ${Number(r.vendeu) || 0}, tem ${Number(r.estoque) || 0}`);
    }
  }

  const parados = lista(d.parados).slice(0, SEMANA_PARADOS);
  linhas.push('', '📉 *PARADOS* (2+ semanas sem vender)');
  if (parados.length) {
    for (const p of parados) {
      linhas.push(`· ${escapeMd(String(p.modelo ?? ''))} — ${Number(p.estoque) || 0} un`);
    }
  } else {
    linhas.push('· nenhum pod parado 👏');
  }

  // Doces/acompanhamentos: uma linha só, que não é pod e não merece seção.
  const extra = lista(d.parados_extra).slice(0, SEMANA_PARADOS_EXTRA);
  if (extra.length) {
    const itens = extra
      .map(p => `${escapeMd(String(p.modelo ?? ''))} ${Number(p.estoque) || 0}`)
      .join(' · ');
    linhas.push('', `🍬 Encalhados: ${itens}`);
  }

  return linhas.join('\n');
}

// Um caminho só para o cron e para o /semana: RPC fora do ar vira aviso, nunca
// silêncio — semanal demais para alguém notar a ausência sozinho.
async function textoRelatorioSemanal() {
  const d = await dadosRelatorioSemanal();
  return d
    ? montarRelatorioSemanal(d)
    : '⚠️ Não consegui montar o relatório da semana. Tente de novo em instantes.';
}

async function handleRelatorioSemanal(chatId) {
  await sendTelegram(chatId, await textoRelatorioSemanal());
}

async function enviarRelatorioSemanal() {
  await sendVendas(await textoRelatorioSemanal());
}

// ---------------------------------------------------------------------------
// Grupo de PEDIDOS + lista do fornecedor + sugestão de compra
//
// O dono cria um grupo novo, chama /chatid lá dentro e guarda o id com
// /setgrupopedidos. O id mora em integration_config ('telegram_grupo_pedidos'),
// não em env var: assim trocar de grupo não pede deploy.
//
// ENQUANTO A CHAVE NÃO EXISTIR os três comandos respondem em qualquer chat que
// o bot já atende — senão o /setgrupopedidos seria impossível de usar (o bot
// ignoraria o grupo novo e o dono não teria como configurar de lá).
// ---------------------------------------------------------------------------

const CONFIG_GRUPO_PEDIDOS = 'telegram_grupo_pedidos';
// Grupo do Estoque 2 ("estoque atualizado"): achado pelo nome, ver grupoEstoque2.
const CONFIG_GRUPO_ESTOQUE2 = 'telegram_grupo_estoque2';

// Chat de pedidos configurado ('' quando ainda não foi). Cacheado junto com o
// resto da config.
async function chatPedidos() {
  return (await lerConfig(CONFIG_GRUPO_PEDIDOS)).trim();
}

// Onde os comandos de pedido valem. Sem chave configurada, valem onde forem
// chamados (ver cabeçalho); com chave, só no grupo de pedidos e no privado.
function podePedidos(chatKey, isPrivadoLucas, pedidosId) {
  if (!pedidosId) return true;
  return String(chatKey) === String(pedidosId) || isPrivadoLucas;
}

// /chatid - id do chat atual. Só o dono, e liberado em QUALQUER chat (é o
// único jeito de descobrir o id de um grupo que o bot ainda não atende).
async function handleChatId(chatId, msg) {
  if (!ehDono(msg && msg.from && msg.from.id)) return;
  const chat = (msg && msg.chat) || {};
  const nome = chat.title || chat.username || '(privado)';
  await sendTelegram(chatId,
    `\u{1F194} *Chat atual*\nid: \`${chatId}\`\ntipo: ${chat.type || '?'}\nnome: ${escapeMd(String(nome))}` +
    '\n\nPra usar este chat como grupo de pedidos: /setgrupopedidos');
}

// /setgrupopedidos [id] - sem argumento usa o chat atual (é o caso normal:
// o dono manda de dentro do grupo novo). Também liberado em qualquer chat.
async function handleSetGrupoPedidos(chatId, text, from) {
  if (!ehDono(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono pode definir o grupo de pedidos.');
    return;
  }
  const arg = (text || '').trim().split(/\s+/)[1];
  const alvo = arg ? arg.trim() : String(chatId);
  if (!/^-?\d+$/.test(alvo)) {
    await sendTelegram(chatId, 'Uso: /setgrupopedidos (no grupo desejado) ou /setgrupopedidos -1001234567890');
    return;
  }
  const ok = await gravarConfig(CONFIG_GRUPO_PEDIDOS, alvo);
  if (!ok) {
    await sendTelegram(chatId, '⚠️ Não consegui gravar a configuração. Tente de novo em instantes.');
    return;
  }
  await sendTelegram(chatId,
    `✅ Grupo de pedidos definido: \`${alvo}\`\n/fornecedor, /apelido e /pedido passam a valer aqui e no seu privado.`);
}

// ---------------------------------------------------------------------------
// Parser da lista do fornecedor
//
// A lista vem colada do WhatsApp: modelos marcados com carta/tridente, sabores
// em bullet, e um monte de recado no meio. Três regras, nesta ordem — ruído
// primeiro, senão um "RECADOS" com emoji viraria modelo e levaria os sabores
// seguintes junto.
// ---------------------------------------------------------------------------

const RE_EMOJI = /\p{Extended_Pictographic}|\uFE0F|\u200D/gu;
const RE_LINHA_MODELO = /[\u{1F0CF}\u{1F531}]/u;   // carta 🃏 ou tridente 🔱
const RE_BULLET = /^[•*\-–—]\s*/;
// Linha só de traço/igual/emoji: separador visual, não tem conteúdo.
const RE_SEPARADOR = /^[\s━─—–\-=_*•~.]+$/;

// Recados e chamadas de venda que aparecem no meio da lista. Comparados sem
// acento e em maiúsculas, então bastam as formas simples aqui.
const RUIDO_FORNECEDOR = [
  'RECADOS', 'QUERIDOS CLIENTES', 'NAO ACEITAMOS', 'AGRADECEMOS',
  'NOVIDADES', 'MELHORES', 'OBRIGADO', 'OBRIGADA', 'FACA SEU PEDIDO',
  'PROMOCAO', 'PROMOCOES', 'ATENCAO', 'PEDIDO MINIMO',
];

function semAcento(s) {
  return (s || '').normalize('NFD').replace(/[\u0300-\u036F]/g, '');
}

function limparNome(s) {
  return (s || '')
    .replace(RE_EMOJI, ' ')
    .replace(/[*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// `ehBullet` afrouxa a regra do preço: uma linha de sabor com preço colado no
// fim ainda é um sabor. Recado continua sendo recado mesmo em bullet.
function ehRuidoFornecedor(linha, ehBullet) {
  const limpa = semAcento(limparNome(linha)).toUpperCase();
  if (!limpa) return true;
  if (RUIDO_FORNECEDOR.some(p => limpa.includes(p))) return true;
  if (!ehBullet && /R\$/.test(linha)) return true;
  return false;
}

// "🍇 2- Grape Pop / Peach Ice": quantidade, traço, sabor. O emoji da frente
// já saiu no limparNome.
const RE_QTD_TRACO = /^(\d+)\s*[-–—]\s*(\S.*)$/;
// Preço colado no fim do sabor: "Grape Ice R$ 45" / "Grape Ice - 45,00".
const RE_PRECO_FIM = /\s*(?:[-–—|]\s*)?R?\$\s*\d+(?:[.,]\d{1,2})?\s*$/i;

// Linha só de maiúsculas (com pelo menos duas letras): título de modelo
// ("IGNITE V400 MIX", "RABBEATS RC50K"). Número no meio é permitido — é o que
// todo nome de modelo tem; o que não pode é COMEÇAR com quantidade.
function ehLinhaMaiuscula(limpa) {
  const letras = limpa.replace(/[^\p{L}]/gu, '');
  return letras.length >= 2 && letras === letras.toUpperCase() && !/^\d/.test(limpa);
}

// Leitura SEM IA (o plano B quando a API falha ou não tem chave). Devolve
// [{ modelo, sabor }] — com `qtd` quando a linha diz quanto tem. Regras, na
// ordem: ruído e separador saem; 🃏/🔱 é modelo; "2- sabor" é sabor com
// quantidade; bullet é sabor; linha toda em maiúsculas é modelo. Sabor antes
// do primeiro modelo é descartado: sem modelo não dá pra dizer de que produto
// ele é.
function parseListaFornecedor(texto) {
  const itens = [];
  const vistos = new Set();
  let modelo = null;

  const pushItem = (sabor, qtd) => {
    if (!modelo || !sabor) return;
    const chave = `${modelo} ${sabor}`.toLowerCase();
    if (vistos.has(chave)) return;
    vistos.add(chave);
    itens.push(qtd == null ? { modelo, sabor } : { modelo, sabor, qtd });
  };

  for (const bruta of String(texto || '').split('\n')) {
    const linha = bruta.trim();
    if (!linha || RE_SEPARADOR.test(linha)) continue;
    const limpa = limparNome(linha);
    // Sem letra nem número ("⸻", "🎉"): separador que o RE_SEPARADOR não conhece.
    if (!/[\p{L}\d]/u.test(limpa)) continue;

    const mQtd = limpa.match(RE_QTD_TRACO);
    const ehBullet = RE_BULLET.test(linha);
    if (ehRuidoFornecedor(linha, ehBullet || !!mQtd)) continue;

    if (RE_LINHA_MODELO.test(linha)) {
      if (limpa) modelo = limpa;
      continue;
    }

    if (mQtd) {
      pushItem(limparNome(mQtd[2].replace(RE_PRECO_FIM, '')), parseInt(mQtd[1], 10));
      continue;
    }

    if (ehBullet) {
      pushItem(limparNome(linha.replace(RE_BULLET, '')));
      continue;
    }

    if (ehLinhaMaiuscula(limpa)) modelo = limpa;
  }
  return itens;
}

// Heurística de "isto é a lista, não conversa": pelo menos um modelo e dois
// sabores, ou seja, 3 linhas com conteúdo. Era 5 linhas e 200 caracteres,
// mas lista de fornecedor pequeno ("IGNITE V400 MIX" + 4 sabores) ficava
// abaixo disso e o bot pedia a lista de novo. Conversa ("beleza, já mando")
// continua de fora: é uma linha só.
function pareceListaFornecedor(texto) {
  return String(texto || '').split('\n').filter(l => l.trim()).length >= 3;
}

// /fornecedor sem lista junto arma a espera: a PRÓXIMA mensagem longa daquele
// mesmo chat/autor é tratada como a lista. Expira sozinho.
const FORNECEDOR_PENDENTE_MS = 10 * 60 * 1000;
const fornecedorPendente = new Map(); // chatKey -> { at, userId }

function armarFornecedorPendente(chatKey, userId) {
  fornecedorPendente.set(String(chatKey), { at: Date.now(), userId: String(userId ?? '') });
}

function consumirFornecedorPendente(chatKey, userId, texto) {
  const p = fornecedorPendente.get(String(chatKey));
  if (!p) return false;
  if (Date.now() - p.at > FORNECEDOR_PENDENTE_MS) {
    fornecedorPendente.delete(String(chatKey));
    return false;
  }
  if (p.userId && p.userId !== String(userId ?? '')) return false;
  if (!pareceListaFornecedor(texto)) return false;
  fornecedorPendente.delete(String(chatKey));
  return true;
}

// Itens sem cadastro podem vir como string ou como {modelo, sabor}.
function rotuloItem(x) {
  if (x == null) return '';
  if (typeof x === 'string') return x;
  const mod = x.modelo || x.model || '';
  const sab = x.sabor || x.flavor || '';
  return [mod, sab].filter(Boolean).join(' · ') || String(x);
}

const DICA_APELIDO =
  '_Se quiser vender algum, cadastre no sistema. Para corrigir nome: /apelido NOME DO FORNECEDOR = Nome no sistema_';

// ---------------------------------------------------------------------------
// Leitura da lista com IA (Claude Haiku)
//
// Cada fornecedor manda a lista de um jeito, e o formato muda sem aviso. Regra
// fixa quebrava calada: "Não achei nenhum item", a lista salva ficava velha e
// o /pedido deixava de fora o que o fornecedor tem. A IA lê qualquer formato;
// o parser de regras fica de plano B (API fora, sem chave, resposta ruim).
//
// A chave vem de ANTHROPIC_API_KEY (Render > Environment). Sem ela o bot não
// quebra: lê pelas regras e avisa.
// ---------------------------------------------------------------------------

// Modelo em env var, como o do Gemini: trocar não pode depender de deploy.
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001';

let clienteAnthropic = null;

// Criado na primeira chamada (não no topo do módulo): a chave pode não existir.
function clienteIA() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!clienteAnthropic) {
    // Uma nova tentativa só: quem mandou a lista está esperando a resposta.
    clienteAnthropic = new Anthropic({ maxRetries: 1, timeout: 90 * 1000 });
  }
  return clienteAnthropic;
}

// Uma chamada com saída em JSON garantida pelo schema (structured outputs).
// Lança em erro de API, resposta cortada ou recusa — o chamador decide o
// plano B.
async function iaJson(cli, system, conteudo, schema, maxTokens = 16000) {
  const resp = await cli.messages.create({
    model: ANTHROPIC_MODEL,
    max_tokens: maxTokens,
    system,
    messages: [{ role: 'user', content: conteudo }],
    output_config: { format: { type: 'json_schema', schema } },
  });
  if (resp.stop_reason !== 'end_turn') throw new Error(`resposta incompleta (${resp.stop_reason})`);
  const texto = resp.content.filter(b => b.type === 'text').map(b => b.text).join('');
  return JSON.parse(texto);
}

const QTD_OU_NULL = { anyOf: [{ type: 'integer' }, { type: 'null' }] };

const SCHEMA_LISTA = {
  type: 'object',
  properties: {
    itens: {
      type: 'array',
      items: {
        type: 'object',
        properties: { modelo: { type: 'string' }, sabor: { type: 'string' }, qtd: QTD_OU_NULL },
        required: ['modelo', 'sabor', 'qtd'],
        additionalProperties: false,
      },
    },
  },
  required: ['itens'],
  additionalProperties: false,
};

const PROMPT_LISTA = [
  'Você lê listas de estoque que fornecedores de pods (cigarro eletrônico) mandam por WhatsApp.',
  'Cada fornecedor escreve de um jeito: o modelo vem numa linha (às vezes com emoji, negrito, traços ou o puff count como "50K"),',
  'e os sabores vêm embaixo, um por linha, às vezes com a quantidade disponível na frente ("2- Grape Ice", "2x Grape Ice", "Grape Ice (2)").',
  'Devolva um item para cada sabor, ligado ao modelo da linha de título acima dele.',
  '- "modelo": o nome do modelo como o fornecedor escreveu, sem emojis nem enfeites. Não traduza nem complete.',
  '- "sabor": o nome do sabor como está escrito, sem emoji, sem quantidade e sem preço. Sabor duplo fica inteiro ("Grape Pop / Peach Ice").',
  '- "qtd": quantas unidades o fornecedor tem daquele sabor, se a lista disser; null se não disser.',
  'Ignore emojis soltos, separadores, preços, títulos de seção, saudações, recados, regras de pedido e propaganda.',
  'Não invente item que não está no texto. Se não houver nenhum sabor, devolva {"itens": []}.',
].join('\n');

// Normaliza o que a IA devolveu: tira vazio, emoji que escapou, repetido e
// quantidade que não é inteiro >= 0. A IA não é confiável só por ter respondido.
function limparItensIA(itens) {
  const vistos = new Set();
  const out = [];
  for (const it of Array.isArray(itens) ? itens : []) {
    const modelo = limparNome(String(it && it.modelo || ''));
    const sabor = limparNome(String(it && it.sabor || ''));
    if (!modelo || !sabor) continue;
    const chave = `${modelo} ${sabor}`.toLowerCase();
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    const qtd = Number.isInteger(it.qtd) && it.qtd >= 0 ? it.qtd : null;
    out.push({ modelo, sabor, qtd });
  }
  return out;
}

// { itens, viaIA, motivo } — motivo diz por que caiu no plano B.
async function lerListaFornecedor(texto) {
  const cli = clienteIA();
  let motivo = 'sem ANTHROPIC_API_KEY';
  if (cli) {
    try {
      const r = await iaJson(cli, PROMPT_LISTA, `<lista>\n${texto}\n</lista>`, SCHEMA_LISTA);
      const itens = limparItensIA(r && r.itens);
      if (itens.length) return { itens, viaIA: true };
      motivo = 'a IA não achou item';
    } catch (err) {
      console.error('fornecedor IA (leitura):', err.message);
      motivo = 'a IA falhou';
    }
  }
  const itens = parseListaFornecedor(texto).map(it => ({ ...it, qtd: it.qtd ?? null }));
  return { itens, viaIA: false, motivo };
}

// ---------------------------------------------------------------------------
// Ligar nome do fornecedor -> cadastro do sistema
//
// Antes isso era só no banco (bot_fornecedor_importar + /apelido), por nome
// quase exato. Agora o bot liga primeiro e manda o NOME DO SISTEMA pro banco:
//   1. comparação normalizada (sem maiúscula, acento, emoji, espaço e
//      pontuação; "50K" = "50000"; código V do nome "(V400Mix)");
//   2. o que sobrar vai pra IA junto com o cadastro, e só vale ligação com
//      certeza "alta" que aponte um nome que EXISTE no cadastro.
// O que nenhum dos dois ligar vai com o nome original — o banco ainda tenta
// pelos apelidos cadastrados.
// ---------------------------------------------------------------------------

// "THE BLACK SHEEP 40K — DUAL FLAVOR" -> "theblacksheep40000dualflavor"
function chaveNome(s) {
  return semAcento(String(s || ''))
    .replace(RE_EMOJI, ' ')
    .toLowerCase()
    .replace(/(\d)\s*k(?![a-z])/g, '$1000')
    .replace(/[^a-z0-9]/g, '');
}

// Chaves de um modelo do sistema. "Ignite 40000 Mix (V400Mix)" também vale
// como "ignite" + "v400mix" — é como o fornecedor escreve ("IGNITE V400 MIX").
function chavesModeloSistema(nome) {
  const chaves = new Set([chaveNome(nome)]);
  const semParen = String(nome).replace(/\([^)]*\)/g, ' ');
  chaves.add(chaveNome(semParen));
  const codigo = (String(nome).match(/\(([^)]+)\)/) || [])[1];
  const marca = semParen.trim().split(/\s+/)[0];
  if (codigo && marca) chaves.add(chaveNome(`${marca} ${codigo}`));
  chaves.delete('');
  return chaves;
}

// chave -> nome, só quando a chave aponta UM nome (ambíguo não liga).
function indiceUnico(nomes, chavesDe) {
  const mapa = new Map();
  for (const nome of nomes) {
    for (const k of chavesDe(nome)) {
      if (!mapa.has(k)) mapa.set(k, new Set());
      mapa.get(k).add(nome);
    }
  }
  const unico = new Map();
  for (const [k, set] of mapa) if (set.size === 1) unico.set(k, [...set][0]);
  return unico;
}

const CERTEZA = { type: 'string', enum: ['alta', 'media', 'baixa'] };

const SCHEMA_LIGA_MODELOS = {
  type: 'object',
  properties: {
    ligacoes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fornecedor: { type: 'string' },
          sistema: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          certeza: CERTEZA,
        },
        required: ['fornecedor', 'sistema', 'certeza'],
        additionalProperties: false,
      },
    },
  },
  required: ['ligacoes'],
  additionalProperties: false,
};

const SCHEMA_LIGA_SABORES = {
  type: 'object',
  properties: {
    ligacoes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          sistema: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          certeza: CERTEZA,
        },
        required: ['id', 'sistema', 'certeza'],
        additionalProperties: false,
      },
    },
  },
  required: ['ligacoes'],
  additionalProperties: false,
};

const PROMPT_LIGA = [
  'Você liga nomes de produtos (pods) escritos por um fornecedor aos nomes do cadastro de uma loja.',
  'Os nomes nunca são iguais: abreviação, erro de digitação ("DINER" = "Dinner"), puff count escrito como "50K" = "50000",',
  'palavras coladas ou separadas, ordem diferente. Para cada nome do fornecedor, aponte o nome do cadastro que é o MESMO produto.',
  'Copie o nome do cadastro exatamente como está na lista de opções.',
  'certeza "alta" só quando não houver dúvida razoável de que é o mesmo produto (mesma marca, mesmo modelo, mesmo puff count).',
  'Se dois nomes do cadastro forem plausíveis, ou se nenhum for, use sistema null e certeza "baixa". Nunca chute.',
].join('\n');

// Liga os modelos que a normalização não ligou. Devolve Map fornecedor -> sistema.
async function ligarModelosIA(cli, pendentes, modelosSistema) {
  const out = new Map();
  if (!cli || !pendentes.length) return out;
  const r = await iaJson(cli, PROMPT_LIGA,
    `<cadastro>\n${modelosSistema.join('\n')}\n</cadastro>\n<fornecedor>\n${pendentes.join('\n')}\n</fornecedor>`,
    SCHEMA_LIGA_MODELOS, 8000);
  const validos = new Set(modelosSistema);
  const pedidos = new Set(pendentes);
  for (const l of (r && r.ligacoes) || []) {
    if (l.certeza === 'alta' && pedidos.has(l.fornecedor) && validos.has(l.sistema)) out.set(l.fornecedor, l.sistema);
  }
  return out;
}

// Liga sabores dentro do modelo já ligado. `pendentes`: [{ id, modelo, sabor,
// opcoes }]. Devolve Map id -> sabor do sistema.
async function ligarSaboresIA(cli, pendentes) {
  const out = new Map();
  if (!cli || !pendentes.length) return out;
  const blocos = pendentes.map(p =>
    `<item id="${p.id}" modelo="${p.modelo}">\nfornecedor: ${p.sabor}\nopções do cadastro:\n${p.opcoes.join('\n')}\n</item>`);
  const r = await iaJson(cli, PROMPT_LIGA, blocos.join('\n'), SCHEMA_LIGA_SABORES, 8000);
  const porId = new Map(pendentes.map(p => [p.id, p]));
  for (const l of (r && r.ligacoes) || []) {
    const p = porId.get(l.id);
    if (p && l.certeza === 'alta' && p.opcoes.includes(l.sistema)) out.set(l.id, l.sistema);
  }
  return out;
}

// Cadastro { modelo -> [sabores] } lido do estoque (zerados inclusos).
async function lerCadastro() {
  const produtos = await readEstoque();
  const cadastro = new Map();
  for (const p of produtos) {
    if (!p.modelo) continue;
    if (!cadastro.has(p.modelo)) cadastro.set(p.modelo, []);
    if (p.sabor && !cadastro.get(p.modelo).includes(p.sabor)) cadastro.get(p.modelo).push(p.sabor);
  }
  return cadastro;
}

// ---------------------------------------------------------------------------
// Ligar o MODELO por partes: marca + puffs + palavras
//
// Juntar o nome inteiro num texto só falhava por causa da ORDEM das palavras
// ("ELFBAR ICE KING 40K" = "elfbaricekind40000" contra "elfbar40000iceking")
// e deixou 84 sabores sem reconhecer numa lista real. Agora o nome é quebrado
// em partes e comparado peça por peça:
//   marca  - primeira palavra (com apelidos de marca: DINER = Dinner, TBS =
//            TheBlackSheep); no fornecedor pode vir separada ("THE BLACK
//            SHEEP" = "TheBlackSheep")
//   puffs  - número com K vira mil, mesmo grudado em letra (TE30K = 30000),
//            ou número de 4+ dígitos (40000)
//   resto  - as outras palavras (ICE, KING, MIX, DUAL, FLAVOR...)
// Candidatos: mesma marca e mesmos puffs. Um só -> ele. Vários -> o de mais
// palavras em comum. Empate -> o único onde os SABORES daquele bloco existem.
// Continua empatado -> não liga (não chuta).
// ---------------------------------------------------------------------------

const MARCA_APELIDO = { diner: 'dinner', tbs: 'theblacksheep' };

// "TheBlackSheep 40000 DualFlavor" -> palavras ["TheBlackSheep", "40000", "Dual", "Flavor"]
// (o CamelCase só é quebrado depois da marca, que é comparada inteira).
function palavrasBrutas(nome) {
  return semAcento(String(nome || ''))
    .replace(RE_EMOJI, ' ')
    .replace(/[()[\]{}]/g, ' ')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
}

// Tira os puffs de uma palavra: "TE30K" -> { puffs: 30000, resto: "te" },
// "RC50000" -> { 50000, "rc" }, "40K" -> { 40000, "" }. V-code ("V400")
// não é puff: fica como palavra.
function separarPuffs(palavra) {
  const p = palavra.toLowerCase();
  let m = p.match(/^(.*?)(\d+)k$/);
  if (m) return { puffs: parseInt(m[2], 10) * 1000, resto: m[1] };
  m = p.match(/^(.*?)(\d{4,})$/);
  if (m) return { puffs: parseInt(m[2], 10), resto: m[1] };
  return { puffs: null, resto: p };
}

// Palavra composta do sistema vira as partes: "DualFlavor" -> dual, flavor;
// "V400Mix" -> v400, mix.
function quebrarPalavra(palavra) {
  return (String(palavra).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]+\d*|\d+/g) || []);
}

// Modelo do SISTEMA em partes.
function partesSistema(nome) {
  const brutas = palavrasBrutas(nome);
  const marca = (brutas[0] || '').toLowerCase();
  let puffs = null;
  const palavras = new Set();
  for (const w of brutas.slice(1)) {
    const sp = separarPuffs(w);
    if (sp.puffs && puffs == null) puffs = sp.puffs;
    for (const q of quebrarPalavra(sp.puffs ? sp.resto : w)) palavras.add(q);
  }
  return { nome, marca, puffs, palavras };
}

// Modelo do FORNECEDOR em partes. A marca é decidida contra a lista de marcas
// do sistema: "the black sheep" junta as três primeiras palavras.
function partesFornecedor(nome, marcasSistema) {
  const brutas = palavrasBrutas(nome).map(w => w.toLowerCase());
  if (!brutas.length) return null;
  brutas[0] = MARCA_APELIDO[brutas[0]] || brutas[0];
  let marca = brutas[0];
  let usadas = 1;
  for (let k = Math.min(3, brutas.length); k >= 1; k--) {
    const junta = brutas.slice(0, k).join('');
    const alvo = MARCA_APELIDO[junta] || junta;
    if (marcasSistema.has(alvo)) { marca = alvo; usadas = k; break; }
  }
  let puffs = null;
  const palavras = new Set();
  for (const w of brutas.slice(usadas)) {
    const sp = separarPuffs(w);
    if (sp.puffs && puffs == null) puffs = sp.puffs;
    for (const q of quebrarPalavra(sp.puffs ? sp.resto : w)) palavras.add(q);
  }
  return { nome, marca, puffs, palavras };
}

function saborCasa(saborFornecedor, opcoes) {
  const k = chaveNome(saborFornecedor);
  return !!k && opcoes.some(o => chaveNome(o) === k);
}

// Escolhe o modelo do sistema para um bloco da lista. `sabores` são os
// sabores daquele bloco (o desempate final). Devolve o nome ou null.
function escolherModelo(nomeFornecedor, sabores, sistemas, cadastro, marcasSistema) {
  const f = partesFornecedor(nomeFornecedor, marcasSistema);
  if (!f) return null;
  // Sem puffs no nome do fornecedor ("IGNITE V400 MIX"): qualquer puff da
  // marca serve, e as palavras (o V-code entra aqui) decidem.
  let cands = sistemas.filter(s => s.marca === f.marca && (f.puffs == null || s.puffs === f.puffs));
  if (!cands.length) return null;
  if (cands.length === 1 && f.puffs != null) return cands[0].nome;

  const comuns = s => [...f.palavras].filter(w => s.palavras.has(w)).length;
  const melhor = Math.max(...cands.map(comuns));
  if (melhor > 0) {
    cands = cands.filter(s => comuns(s) === melhor);
    if (cands.length === 1) return cands[0].nome;
  } else if (f.puffs == null) {
    // Sem puffs E sem palavra em comum: é só a marca — fraco demais.
    return null;
  }

  // Empate: fica o único candidato onde os sabores do bloco existem.
  const porSabor = cands.map(s => ({ s, n: sabores.filter(sb => saborCasa(sb, cadastro.get(s.nome) || [])).length }));
  const max = Math.max(...porSabor.map(x => x.n));
  const vencedores = porSabor.filter(x => x.n === max);
  return max > 0 && vencedores.length === 1 ? vencedores[0].s.nome : null;
}

// Apelidos cadastrados pelo /apelido: { chave do nome do fornecedor -> modelo
// do sistema }. Têm prioridade sobre a regra acima. A leitura depende da RPC
// bot_fornecedor_apelidos; enquanto ela não existir no banco, o mapa fica
// vazio (e o banco continua aplicando os apelidos do lado dele).
async function lerApelidos() {
  const mapa = new Map();
  try {
    const d = await callRpc('bot_fornecedor_apelidos', { p_token: BOT_SYNC_TOKEN });
    const lista = Array.isArray(d) ? d : (d && Array.isArray(d.apelidos) ? d.apelidos : []);
    for (const a of lista) {
      const k = chaveNome(a && a.apelido);
      if (k && a.modelo) mapa.set(k, String(a.modelo));
    }
  } catch (err) {
    if (!rpcAusente(err.message)) console.error('bot_fornecedor_apelidos:', err.message);
  }
  return mapa;
}

// Itens do fornecedor -> cada um com `sistema: { modelo, sabor } | null` e
// `modeloSistema` (o modelo ligado, mesmo quando o sabor não ligou).
async function ligarAoCadastro(itens, cadastro, apelidos = new Map()) {
  const cli = clienteIA();
  const modelosSistema = [...cadastro.keys()];
  const sistemas = modelosSistema.map(partesSistema);
  const marcasSistema = new Set(sistemas.map(s => s.marca));

  // Blocos: um por nome de modelo do fornecedor, com os sabores dele.
  const blocos = new Map();
  for (const it of itens) {
    if (!blocos.has(it.modelo)) blocos.set(it.modelo, []);
    blocos.get(it.modelo).push(it.sabor);
  }

  // 1) modelos: apelido > regra das partes > IA (só pra quem não teve nem
  //    candidato — empate não vai pra IA: não chutar vale pra ela também)
  const modeloDe = new Map();
  const semCandidato = [];
  for (const [nome, sabores] of blocos) {
    const porApelido = apelidos.get(chaveNome(nome));
    if (porApelido && cadastro.has(porApelido)) { modeloDe.set(nome, porApelido); continue; }
    const m = escolherModelo(nome, sabores, sistemas, cadastro, marcasSistema);
    if (m) { modeloDe.set(nome, m); continue; }
    const f = partesFornecedor(nome, marcasSistema);
    if (!f || !sistemas.some(s => s.marca === f.marca)) semCandidato.push(nome);
  }
  try {
    for (const [f, sis] of await ligarModelosIA(cli, semCandidato, modelosSistema)) modeloDe.set(f, sis);
  } catch (err) {
    console.error('fornecedor IA (modelos):', err.message);
  }

  // 2) sabores dentro do modelo ligado: comparação sem maiúscula, espaço,
  //    barra e pontuação; depois IA no que sobrar
  const ligados = itens.map(it => ({ ...it, sistema: null, modeloSistema: modeloDe.get(it.modelo) || null }));
  const pendentes = [];
  ligados.forEach((it, id) => {
    if (!it.modeloSistema) return;
    const opcoes = cadastro.get(it.modeloSistema) || [];
    const sabor = indiceUnico(opcoes, sb => [chaveNome(sb)]).get(chaveNome(it.sabor));
    if (sabor) it.sistema = { modelo: it.modeloSistema, sabor };
    else if (opcoes.length) pendentes.push({ id, modelo: it.modeloSistema, sabor: it.sabor, opcoes });
  });
  try {
    for (const [id, sabor] of await ligarSaboresIA(cli, pendentes)) {
      ligados[id].sistema = { modelo: ligados[id].modeloSistema, sabor };
    }
  } catch (err) {
    console.error('fornecedor IA (sabores):', err.message);
  }
  return ligados;
}

const MAX_NAO_RECONHECIDOS = 40;

async function handleFornecedor(chatId, texto, from) {
  if (!ehDono(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono pode importar a lista do fornecedor.');
    return;
  }
  const r = await importarListaFornecedor(texto);
  await sendTelegram(chatId, r.texto);
}

// Lê, liga ao cadastro e importa. { ok, texto } — o texto é a resposta pronta.
// Usada pelo /fornecedor e pela lista colada no sistema (fila).
async function importarListaFornecedor(texto) {
  const { itens, viaIA, motivo } = await lerListaFornecedor(texto);
  if (!itens.length) {
    return { ok: false, texto:
      `❌ Não achei nenhum item nessa lista${viaIA ? '' : ` (li sem IA: ${motivo})`}.\nConfere se colou a lista inteira, com os nomes dos modelos e os sabores.` };
  }

  // Sem cadastro não dá pra ligar nada: manda como veio (o banco ainda casa
  // pelo nome e pelos apelidos) e avisa.
  let ligados = null;
  try {
    ligados = await ligarAoCadastro(itens, await lerCadastro(), await lerApelidos());
  } catch (err) {
    console.error('fornecedor: cadastro:', err.message);
  }

  const pItens = (ligados || itens.map(it => ({ ...it, sistema: null, modeloSistema: null }))).map(it => ({
    modelo: it.sistema ? it.sistema.modelo : (it.modeloSistema || it.modelo),
    sabor: it.sistema ? it.sistema.sabor : it.sabor,
    qtd: it.qtd ?? null,
  }));

  let r = null;
  try {
    r = await callRpc('bot_fornecedor_importar', { p_token: BOT_SYNC_TOKEN, p_itens: pItens });
  } catch (err) {
    console.error('bot_fornecedor_importar:', err.message);
    return { ok: false, texto: rpcAusente(err.message)
      ? '⚠️ A RPC `bot_fornecedor_importar` não existe no banco — falta rodar o SQL do fornecedor.'
      : '⚠️ Erro ao importar a lista. Tente de novo em instantes.' };
  }
  if (!r || r.ok === false) {
    const detalhe = r && (r.erro || r.msg);
    return { ok: false, texto: `⚠️ ${detalhe || 'Não consegui importar a lista.'}` };
  }

  const casaramBanco = Number(r.casaram) || 0;
  const linhas = [];
  if (ligados) {
    const ok = ligados.filter(it => it.sistema);
    const modelos = new Set(ok.map(it => it.sistema.modelo)).size;
    linhas.push(`✅ *${ok.length} ${ok.length === 1 ? 'sabor reconhecido' : 'sabores reconhecidos'} em ${modelos} ${modelos === 1 ? 'modelo' : 'modelos'}*`);
    // O banco ainda liga pelos apelidos o que o bot não ligou.
    if (casaramBanco > ok.length) linhas.push(`🔗 +${casaramBanco - ok.length} ligados pelos apelidos cadastrados`);
    if (casaramBanco < ok.length) linhas.push(`⚠️ O banco só confirmou ${casaramBanco} — confira o cadastro.`);
    linhas.push(viaIA ? '_Lista lida com IA._' : `_Lista lida sem IA (${escapeMd(motivo)})._`);

    // Dois grupos, pra mensagem caber e dizer o que fazer: modelo que não
    // existe (cadastrar ou /apelido) aparece UMA vez, com quantos sabores; sabor
    // que não existe dentro de um modelo que existe aparece um por um.
    const semModelo = new Map();
    for (const it of ligados) {
      if (!it.modeloSistema) semModelo.set(it.modelo, (semModelo.get(it.modelo) || 0) + 1);
    }
    const semSabor = ligados.filter(it => it.modeloSistema && !it.sistema);
    if (semModelo.size) {
      linhas.push('', `❓ *Modelo não encontrado (${semModelo.size}):*`);
      for (const [nome, n] of [...semModelo].slice(0, MAX_NAO_RECONHECIDOS)) {
        linhas.push(`• ${escapeMd(nome)} (${n} ${n === 1 ? 'sabor' : 'sabores'})`);
      }
      if (semModelo.size > MAX_NAO_RECONHECIDOS) linhas.push(`… e mais ${semModelo.size - MAX_NAO_RECONHECIDOS}`);
    }
    if (semSabor.length) {
      linhas.push('', `❓ *Sabor não encontrado (${semSabor.length}):*`);
      for (const it of semSabor.slice(0, MAX_NAO_RECONHECIDOS)) {
        linhas.push(`• ${escapeMd(it.modeloSistema)} · ${escapeMd(it.sabor)}`);
      }
      if (semSabor.length > MAX_NAO_RECONHECIDOS) linhas.push(`… e mais ${semSabor.length - MAX_NAO_RECONHECIDOS}`);
    }
    if (semModelo.size || semSabor.length) {
      linhas.push('', DICA_APELIDO, '🔗 _Ou ligue cada nome ao produto certo no sistema (Estoque > Reposição): fica guardado para as próximas listas._');
    }
  } else {
    linhas.push(`✅ *Lista importada* — ${casaramBanco} de ${itens.length} itens casaram pelo nome`);
    linhas.push('⚠️ Não consegui ler o cadastro pra ligar os nomes; mandei a lista como veio.');
    linhas.push(viaIA ? '_Lista lida com IA._' : `_Lista lida sem IA (${escapeMd(motivo)})._`);
  }

  return { ok: true, texto: linhas.join('\n') };
}

// /apelido TE 30K = Elfbar 30000
async function handleApelido(chatId, text, from) {
  if (!ehDono(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono pode cadastrar apelido.');
    return;
  }
  const corpo = (text || '').replace(/^\/apelido(@\S+)?\s*/i, '');
  const corte = corpo.indexOf('=');
  const apelido = corte >= 0 ? corpo.slice(0, corte).trim() : '';
  const modelo = corte >= 0 ? corpo.slice(corte + 1).trim() : '';
  if (!apelido || !modelo) {
    await sendTelegram(chatId, 'Uso: `/apelido TE 30K = Elfbar 30000`\n(nome do fornecedor = nome no sistema)');
    return;
  }

  let r = null;
  try {
    r = await callRpc('bot_fornecedor_apelido', {
      p_token: BOT_SYNC_TOKEN, p_apelido: apelido, p_modelo: modelo,
    });
  } catch (err) {
    console.error('bot_fornecedor_apelido:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_fornecedor_apelido` não existe no banco — falta rodar o SQL do fornecedor.'
      : '⚠️ Erro ao gravar o apelido. Tente de novo em instantes.');
    return;
  }
  if (!r || r.ok === false) {
    const detalhe = r && (r.erro || r.msg);
    await sendTelegram(chatId, `⚠️ ${detalhe || `Não consegui ligar "${apelido}" a "${modelo}".`}`);
    return;
  }
  await sendTelegram(chatId, `\u{1F517} Apelido gravado: *${escapeMd(apelido)}* → *${escapeMd(modelo)}*`);
}

// ---------------------------------------------------------------------------
// /pedido - sugestão de compra
//
// SÓ SUGESTÃO: não encosta no estoque. Estoque continua mudando só pelo fluxo
// de reposição.
// ---------------------------------------------------------------------------

const PEDIDO_SEMANAS_PADRAO = 4;

// "/pedido", "/pedido 15000", "/pedido 15000 8", "/pedido detalhe 15000".
function parseArgsPedido(text) {
  const tokens = (text || '').trim().split(/\s+/).slice(1);
  let detalhe = false;
  if (tokens.length && /^detalhe$/i.test(tokens[0])) { detalhe = true; tokens.shift(); }
  const nums = tokens.filter(t => /^\d+$/.test(t)).map(Number);
  return {
    detalhe,
    teto: nums.length ? nums[0] : null,
    semanas: nums.length > 1 ? nums[1] : PEDIDO_SEMANAS_PADRAO,
  };
}

// Cada grupo da RPC ({ modelo, itens: [{ sabor, qtd, estoque, vendas }] }) vira
// um bloco de texto. A ORDEM não é mexida aqui: os grupos já vêm por prioridade
// de giro e os itens de cada grupo por quantidade — reordenar seria desfazer o
// cálculo da RPC. O corte em mensagens é por BLOCO, nunca no meio de um: a
// mensagem é encaminhada pro fornecedor inteira.
function blocosPedido(grupos, detalhe) {
  return (grupos || []).map(g => {
    const linhas = [`\u{1F0CF} *${escapeMd(String(g.modelo ?? ''))}* \u{1F0CF}`];
    for (const it of g.itens || []) {
      const qtd = Number(it.qtd) || 0;
      if (!qtd) continue;
      let linha = `${qtd} ${escapeMd(String(it.sabor ?? ''))}`;
      if (detalhe) {
        const tem = it.estoque != null ? it.estoque : '?';
        const vendeu = it.vendas != null ? it.vendas : '?';
        linha += ` (tem ${tem} · vendeu ${vendeu})`;
      }
      linhas.push(linha);
    }
    return linhas.join('\n');
  }).filter(b => b.includes('\n')); // modelo sem nenhum sabor sugerido não entra
}

// Junta os blocos em mensagens de até `max`, sem quebrar bloco. Bloco que
// sozinho passa do limite cai no splitMessage (aí não tem escolha).
function dividirBlocos(blocos, max = 3800) {
  const msgs = [];
  let buf = '';
  for (const bloco of blocos) {
    if (bloco.length > max) {
      if (buf) { msgs.push(buf); buf = ''; }
      msgs.push(...splitMessage(bloco, max));
      continue;
    }
    const candidato = buf ? `${buf}\n\n${bloco}` : bloco;
    if (candidato.length > max) { msgs.push(buf); buf = bloco; }
    else { buf = candidato; }
  }
  if (buf) msgs.push(buf);
  return msgs;
}

// ---------------------------------------------------------------------------
// Comprovantes de pagamento (foto/PDF no grupo de VENDAS)
//
// Foto entra → Gemini lê o valor → RPC registra e soma no caixa do dia, e de
// quebra acusa comprovante reenviado (mesmo código de transação). É o que pega
// o golpe de reenviar o comprovante de ontem pra levar pedido novo.
//
// REGRA DE OURO: nunca registrar valor sem confiança. Leitura errada de valor
// vira caixa errado, e caixa errado só aparece no fim do dia — quando ninguém
// mais lembra de qual foto era. Na dúvida, o bot pergunta.
// ---------------------------------------------------------------------------

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_API_BASE = process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com';
// Nome do modelo em env var porque ele muda de geração sem avisar; trocar não
// pode depender de deploy.
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite';

// Acima disso não vale a pena tentar: o getFile do Telegram para em 20 MB e o
// Gemini recusa inline data grande. Melhor pedir o valor na hora.
const COMPROVANTE_MAX_BYTES = 15 * 1024 * 1024;

// Valores fora desta faixa entram, mas com aviso: é venda atípica ou erro de
// leitura, e os dois merecem um olho humano.
const COMPROVANTE_MIN = 20;
const COMPROVANTE_MAX = 2000;

const MIMES_COMPROVANTE = ['image/jpeg', 'image/png', 'application/pdf'];

// Foto ou documento que vale a pena tentar ler. Sticker, vídeo e áudio ficam de
// fora. Da foto pegamos o MAIOR tamanho: o Telegram manda várias resoluções e
// as menores borram o valor.
function arquivoComprovante(msg) {
  if (!msg) return null;
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const maior = msg.photo.reduce((a, b) => ((b.file_size || 0) > (a.file_size || 0) ? b : a));
    return { fileId: maior.file_id, mime: 'image/jpeg', size: maior.file_size || 0 };
  }
  const doc = msg.document;
  if (doc && MIMES_COMPROVANTE.includes(String(doc.mime_type || '').toLowerCase())) {
    return { fileId: doc.file_id, mime: String(doc.mime_type).toLowerCase(), size: doc.file_size || 0 };
  }
  return null;
}

// Uma legenda que é comando ou movimento continua sendo comando/movimento: a
// foto vira só um anexo. Sem isso, mandar a foto com "-2 elfbar cherry" na
// legenda deixaria de dar baixa.
function legendaEhComando(texto) {
  const t = (texto || '').trim();
  if (!t) return false;
  const c = t.charAt(0);
  return c === '/' || c === '+' || c === '-';
}

async function baixarArquivoTelegram(fileId) {
  const fetch = (await import('node-fetch')).default;
  const resp = await fetch(`${TELEGRAM_API}/getFile?file_id=${encodeURIComponent(fileId)}`);
  if (!resp.ok) throw new Error(`getFile HTTP ${resp.status}`);
  const data = await resp.json();
  const caminho = data && data.result && data.result.file_path;
  if (!caminho) throw new Error('getFile sem file_path');

  const arq = await fetch(`${TELEGRAM_API_BASE}/file/bot${TELEGRAM_TOKEN}/${caminho}`);
  if (!arq.ok) throw new Error(`download HTTP ${arq.status}`);
  const buf = Buffer.from(await arq.arrayBuffer());
  if (!buf.length) throw new Error('arquivo vazio');
  return buf;
}

const PROMPT_COMPROVANTE = [
  'Você recebe a imagem de um comprovante de pagamento brasileiro (Pix, TED, transferência ou cartão).',
  'Responda SOMENTE com JSON puro, sem texto em volta e sem blocos de código, neste formato:',
  '{"valor": 150.00, "codigo": "E12345...", "pago_em": "2026-09-15T16:42:00", "pagador": "Fulano", "banco": "Nubank", "confianca": "alta"}',
  '- "valor": valor pago em reais, número com ponto decimal e sem separador de milhar.',
  '- "codigo": identificador da transação (E2E do Pix, ID da transação ou autenticação); null se não houver.',
  '- "pago_em": data e hora do pagamento em ISO 8601; null se não houver.',
  '- "pagador": nome de quem pagou; null se não houver.',
  '- "banco": instituição do comprovante; null se não houver.',
  '- "confianca": "alta", "media" ou "baixa".',
  'Se não conseguir ler o valor com segurança, responda {"valor": null, "confianca": "baixa"}.',
  'Se a imagem não for um comprovante de pagamento, responda {"valor": null, "confianca": "baixa"}.',
].join('\n');

// O modelo às vezes embrulha o JSON em ```json apesar do pedido; tirar a cerca
// é mais barato que perder a leitura.
function parseJsonModelo(texto) {
  const limpo = String(texto || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(limpo); } catch (_) { return null; }
}

// Falha de leitura que NÃO é culpa da foto (leitor ocupado, Telegram não
// entregou o arquivo, rede): o bot tenta de novo sozinho, com estes intervalos.
// Se nem assim der, avisa no grupo — nunca fica em silêncio.
const ESPERAS_COMPROVANTE_MS = [2000, 5000, 10000];
const FALHA_TECNICA = Symbol('falha técnica na leitura');

// Roda `fn` até dar certo. `fn` devolve FALHA_TECNICA (ou lança) quando vale
// tentar de novo. Só a ÚLTIMA falha vai pro registro de erros; as do meio ficam
// no log comum, pra não encher o registro com o que se resolveu sozinho.
async function tentarDeNovo(oque, fn) {
  for (let tentativa = 0; ; tentativa++) {
    const ultima = tentativa >= ESPERAS_COMPROVANTE_MS.length;
    let motivo;
    try {
      const r = await fn((m) => { motivo = m; });
      if (r !== FALHA_TECNICA) return r;
    } catch (err) {
      motivo = err.message;
    }
    if (ultima) {
      console.error(`${oque}: ${motivo} (desisti depois de ${tentativa + 1} tentativas)`);
      return FALHA_TECNICA;
    }
    console.log(`${oque}: ${semToken(String(motivo))} (tentativa ${tentativa + 1}; vou tentar de novo)`);
    await new Promise(r => setTimeout(r, ESPERAS_COMPROVANTE_MS[tentativa]));
  }
}

// Lê o comprovante. Nunca lança. null = leu e não achou valor (a foto é que não
// serve); FALHA_TECNICA = o leitor não respondeu nem depois das tentativas.
async function lerComprovante(buffer, mime) {
  if (!GEMINI_API_KEY) { console.error('comprovante: GEMINI_API_KEY não definida'); return null; }
  return tentarDeNovo('gemini', (falhou) => lerComprovanteUmaVez(buffer, mime, falhou));
}

async function lerComprovanteUmaVez(buffer, mime, falhou) {
  try {
    const fetch = (await import('node-fetch')).default;
    const url = `${GEMINI_API_BASE}/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: PROMPT_COMPROVANTE },
            { inline_data: { mime_type: mime, data: buffer.toString('base64') } },
          ],
        }],
        // temperature 0 + responseMimeType: o valor de um comprovante não é
        // lugar pra criatividade, e JSON forçado evita parse de texto solto.
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      }),
    });
    if (!resp.ok) {
      const detalhe = await resp.text().catch(() => '');
      // Ocupado (429/5xx) passa sozinho: vale tentar de novo. Os outros
      // (chave errada, pedido recusado) não mudam na próxima tentativa.
      if (resp.status === 429 || resp.status >= 500) {
        falhou(`HTTP ${resp.status}: ${detalhe.slice(0, 300)}`);
        return FALHA_TECNICA;
      }
      console.error(`gemini HTTP ${resp.status}: ${detalhe.slice(0, 300)}`);
      return null;
    }
    const data = await resp.json();
    const texto = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!texto) { console.error('gemini: resposta sem texto', JSON.stringify(data).slice(0, 300)); return null; }
    return parseJsonModelo(texto);
  } catch (err) {
    falhou(err.message);
    return FALHA_TECNICA;
  }
}

// Valor só vale com confiança alta/média E número positivo. "baixa" é o próprio
// modelo dizendo que chutou — registrar isso seria pior que não ler.
function valorConfiavel(lido) {
  if (!lido) return null;
  const conf = String(lido.confianca || '').toLowerCase();
  if (conf !== 'alta' && conf !== 'media' && conf !== 'média') return null;
  const valor = Number(lido.valor);
  if (!Number.isFinite(valor) || valor <= 0) return null;
  return valor;
}

// Lê e registra o comprovante. NÃO manda nada: quem chama decide o que vai
// pro grupo de vendas (só aviso sem valor) e o que vai pro de faturamento.
//   null                                    -> não é arquivo de comprovante
//   { lido: false }                         -> não leu o valor (nada gravado)
//   { lido: true, erro: true, texto }       -> leu, mas o registro falhou
//   { lido: true, duplicado, motivo, ... }  -> leu e o banco registrou/recusou
// Nunca lança.
async function registrarComprovante(chatId, msg) {
  const arquivo = arquivoComprovante(msg);
  if (!arquivo) return null;

  if (arquivo.size > COMPROVANTE_MAX_BYTES) {
    console.log('comprovante: arquivo grande demais pra ler');
    return { lido: false };
  }

  // Baixar do Telegram e ler: os dois tentam de novo sozinhos. Se mesmo assim
  // não der, é falha técnica (não é a foto que está ruim) e o aviso é outro.
  const buffer = await tentarDeNovo('comprovante', () => baixarArquivoTelegram(arquivo.fileId));
  if (buffer === FALHA_TECNICA) return { lido: false, falhaTecnica: true };
  const lido = await lerComprovante(buffer, arquivo.mime);
  if (lido === FALHA_TECNICA) return { lido: false, falhaTecnica: true };

  const valor = valorConfiavel(lido);
  if (valor == null) {
    // Inclui imagem que nem é comprovante: sem valor, não registra nada.
    return { lido: false };
  }

  let r = null;
  try {
    r = await callRpc('bot_comprovante_registrar', {
      p_token: BOT_SYNC_TOKEN,
      p_valor: valor,
      p_codigo: lido.codigo ?? null,
      p_pago_em: lido.pago_em ?? null,
      p_pagador: lido.pagador ?? null,
      p_banco: lido.banco ?? null,
      p_chat_id: chatId,
      p_message_id: msg.message_id,
      p_arquivo_id: arquivo.fileId,
      // Quem mandou o comprovante: o banco divide o caixa por vendedor (Baixas x dinheiro).
      p_bruto: { ...lido, enviado_por: metaUsuario(msg.from) },
    });
  } catch (err) {
    console.error('bot_comprovante_registrar:', err.message);
    return {
      lido: true, erro: true, valor, leitura: lido,
      texto: rpcAusente(err.message)
        ? '⚠️ A RPC `bot_comprovante_registrar` não existe no banco — falta rodar o SQL do comprovante.'
        : `⚠️ Li R$ ${fmtBR(valor)}, mas não consegui registrar.`,
    };
  }
  if (!r || r.ok === false) {
    const detalhe = r && (r.erro || r.msg);
    return { lido: true, erro: true, valor, leitura: lido, texto: `⚠️ ${detalhe || `Li R$ ${fmtBR(valor)}, mas não consegui registrar.`}` };
  }

  return {
    lido: true,
    duplicado: !!r.duplicado,
    motivo: String(r.motivo ?? ''),
    quando: String(r.quando ?? r.anterior_em ?? ''),
    valor,
    leitura: lido,
    registro: r,
  };
}

// O grupo de VENDAS (onde chegam os comprovantes) nunca vê valor: o vendedor
// novo não acompanha faturamento. Só estes avisos, e só quando pedem ação.
const AVISO_COMPROVANTE_DUPLICADO = '⚠️ Esse comprovante já foi registrado antes. Não dei baixa de novo.';
const AVISO_COMPROVANTE_ILEGIVEL = '⚠️ Não consegui ler esse comprovante. Manda de novo, com a foto mais nítida.';
// O leitor ou o Telegram falharam mesmo depois das tentativas: a foto pode
// estar ótima, então o pedido é só reenviar.
const AVISO_COMPROVANTE_REENVIE = '⚠️ Não consegui ler esse comprovante, reenvie a foto.';
const AVISO_COMPROVANTE_FALHOU ='⚠️ Não consegui registrar esse comprovante. Manda de novo em instantes.';

// null = nada a dizer no grupo de vendas (comprovante registrado).
function avisoComprovanteVendas(comp) {
  if (!comp) return null;
  if (comp.falhaTecnica) return AVISO_COMPROVANTE_REENVIE;
  if (!comp.lido) return AVISO_COMPROVANTE_ILEGIVEL;
  if (comp.erro) return AVISO_COMPROVANTE_FALHOU;
  if (comp.duplicado && comp.motivo === 'codigo') return AVISO_COMPROVANTE_DUPLICADO;
  return null;
}

// Foto sozinha no grupo de vendas.
async function handleComprovante(chatId, msg) {
  const comp = await registrarComprovante(chatId, msg);
  const aviso = avisoComprovanteVendas(comp);
  if (aviso) await sendTelegram(chatId, aviso);
  await publicarComprovante(comp, msg);
}

// Link pra mensagem original. Só supergrupo (-100…) ou grupo com @ tem link;
// grupo comum não tem como, e aí a linha simplesmente não sai.
function linkMensagem(msg) {
  const chat = (msg && msg.chat) || {};
  if (!msg || msg.message_id == null) return null;
  if (chat.username) return `https://t.me/${chat.username}/${msg.message_id}`;
  const id = String(chat.id ?? '');
  const m = id.match(/^-100(\d+)$/);
  if (m) return `https://t.me/c/${m[1]}/${msg.message_id}`;
  return null;
}

// Faturamento do dia já com este comprovante. O total vem da própria RPC de
// registro (mesma transação); se ela não mandar, pergunta ao caixa do dia.
// O dia é o da loja (vira às 3h) — quem decide é o banco.
async function linhaFaturamentoDia(r) {
  let total = r && r.total_dia;
  let qtd = r && r.qtd_dia;
  if (total == null) {
    try {
      const d = await callRpc('bot_caixa_dia', { p_token: BOT_SYNC_TOKEN });
      if (d && d.ok !== false) { total = d.comprovantes_total; qtd = d.comprovantes_qtd; }
    } catch (err) {
      console.error('bot_caixa_dia:', err.message);
    }
  }
  if (total == null) return '⚠️ _Não consegui puxar o faturamento do dia._';
  return `📊 Faturamento de hoje: *R$ ${fmtBR(total)}* (${qtd ?? 0} comprovantes)`;
}

// Texto do grupo de faturamento: quem mandou, a leitura, os itens da baixa
// (quando vieram na legenda), o total do dia e o link.
async function textoComprovanteFaturamento(comp, msg, itens = []) {
  const quem = nomeAutor(msg && msg.from);
  const linhas = [`💰 *Comprovante*${quem ? ` · ${escapeMd(quem)}` : ''}`];
  if (comp.erro) {
    linhas.push(comp.texto, '_Não entrou no total do dia. Pedi pro vendedor reenviar._');
  } else {
    const l = comp.leitura || {};
    linhas.push(`Valor: *R$ ${fmtBR(comp.valor)}*`);
    const detalhes = [l.banco && `Banco: ${escapeMd(String(l.banco))}`, l.pagador && `Pagador: ${escapeMd(String(l.pagador))}`]
      .filter(Boolean);
    if (detalhes.length) linhas.push(detalhes.join(' · '));
    if (itens.length) linhas.push(`Itens: ${itens.map(i => escapeMd(i)).join(', ')}`);
    if (comp.valor > COMPROVANTE_MAX || comp.valor < COMPROVANTE_MIN) linhas.push('⚠️ _valor fora do padrão, confere aí_');
    if (comp.duplicado) {
      const quando = comp.quando ? ` (${escapeMd(comp.quando)})` : '';
      linhas.push(`⚠️ _Já entrou um comprovante de mesmo valor há pouco${quando}. Confira se não é repetido._`);
    }
    linhas.push(await linhaFaturamentoDia(comp.registro));
  }
  const link = linkMensagem(msg);
  if (link) linhas.push(`🔗 [Ver mensagem](${link})`);
  return linhas.join('\n');
}

// Manda pro grupo de faturamento tudo que é comprovante registrado (ou que
// falhou ao registrar). Repetido pelo código e foto ilegível não vão: não
// entraram no total.
async function publicarComprovante(comp, msg, itens) {
  if (!comp || !comp.lido) return;
  if (comp.duplicado && comp.motivo === 'codigo') return;
  await enviarFaturamento(await textoComprovanteFaturamento(comp, msg, itens));
}

// ---------------------------------------------------------------------------
// /caixa — o que entrou de dinheiro no dia
//
// SEM COMPARAÇÃO COM AS VENDAS DO SISTEMA: o total do sistema sai do preço de
// tabela, mas venda real tem desconto e negociação. A "diferença" dava vermelho
// todo santo dia sem nada de errado ter acontecido — número que sempre acusa
// não acusa nada, e o pessoal para de olhar.
// ---------------------------------------------------------------------------

// Acima disso a lista vira parede de texto no grupo; fica só o resumo.
const CAIXA_MAX_LISTA = 15;

// `data` ISO (YYYY-MM-DD) ou null = hoje. `compacto` corta a lista de itens —
// é o modo do resumo das 3h, que já é uma mensagem longa. Nunca lança.
async function textoCaixa(data, { compacto = false } = {}) {
  let d = null;
  try {
    const body = { p_token: BOT_SYNC_TOKEN };
    if (data) body.p_data = data;
    d = await callRpc('bot_caixa_dia', body);
  } catch (err) {
    console.error('bot_caixa_dia:', err.message);
    return rpcAusente(err.message)
      ? '⚠️ A RPC `bot_caixa_dia` não existe no banco — falta rodar o SQL do comprovante.'
      : '⚠️ Erro ao consultar o caixa do dia.';
  }
  if (!d || d.ok === false) return `⚠️ ${(d && (d.erro || d.msg)) || 'Erro ao consultar o caixa do dia.'}`;

  const dia = d.dia || d.data || (data ? data.split('-').reverse().slice(0, 2).join('/') : 'hoje');
  const qtd = Number(d.comprovantes_qtd) || 0;
  const linhas = [`💵 *CAIXA DE ${escapeMd(String(dia))}*`];

  if (!qtd) {
    linhas.push('Nenhum comprovante registrado.');
    return linhas.join('\n');
  }

  linhas.push(`Total recebido: *R$ ${fmtBR(d.comprovantes_total)}*`);
  linhas.push(`${qtd} comprovantes · ticket médio R$ ${fmtBR(d.ticket_medio)}`);

  const itens = Array.isArray(d.itens) ? d.itens : [];
  if (!compacto && itens.length && itens.length <= CAIXA_MAX_LISTA) {
    linhas.push('');
    for (const it of itens) {
      linhas.push(`${escapeMd(String(it.hora ?? ''))} · R$ ${fmtBR(it.valor)}`);
    }
  }
  return linhas.join('\n');
}

async function handleCaixa(chatId, text, from) {
  const tokens = (text || '').trim().split(/\s+/).slice(1);
  const sub = (tokens[0] || '').toLowerCase();

  // /caixa corrigir [DD/MM]
  if (sub === 'corrigir') {
    const data = tokens[1] ? parseDataComando(`x ${tokens[1]}`) : null;
    if (tokens[1] && !data) { await sendTelegram(chatId, 'Uso: /caixa corrigir (hoje) ou /caixa corrigir 15/09'); return; }
    await handleCaixaCorrigir(chatId, data);
    return;
  }

  // /caixa apagar N
  if (sub === 'apagar') {
    const n = parseInt(tokens[1], 10);
    if (!n || n < 1) { await sendTelegram(chatId, 'Uso: /caixa apagar 2 (o número vem da lista do `/caixa corrigir`)'); return; }
    await handleCaixaApagar(chatId, n, from);
    return;
  }

  // /caixa valor N 235
  if (sub === 'valor') {
    const n = parseInt(tokens[1], 10);
    const valor = parseValorArg(tokens[2]);
    if (!n || n < 1 || valor == null) {
      await sendTelegram(chatId, 'Uso: /caixa valor 2 235 (número da lista + valor novo)');
      return;
    }
    await handleCaixaValor(chatId, n, valor, from);
    return;
  }

  if (tokens[0] && !parseDataComando(text)) {
    await sendTelegram(chatId, 'Uso: /caixa · /caixa 15/09 · /caixa corrigir');
    return;
  }
  await sendTelegram(chatId, await textoCaixa(parseDataComando(text)));
}

// ---------------------------------------------------------------------------
// Grupo de FATURAMENTO (números do dinheiro, círculo pequeno)
//
// Os comprovantes continuam chegando no grupo de VENDAS, mas a leitura de cada
// um (com o faturamento do dia) e todos os totais saem SÓ aqui. É a razão de ser do grupo: quem vê faturamento não precisa ver (nem
// deve ver) o fluxo de foto e baixa do dia.
//
// Mesmo mecanismo do grupo de pedidos: o id mora em integration_config
// ('telegram_grupo_faturamento'), então trocar de grupo não pede deploy.
// ---------------------------------------------------------------------------

const CONFIG_GRUPO_FATURAMENTO = 'telegram_grupo_faturamento';

async function chatFaturamento() {
  return (await lerConfig(CONFIG_GRUPO_FATURAMENTO)).trim();
}

// Tudo que é valor da loja passa por aqui. Sem o grupo configurado o texto NÃO
// vai pra lugar nenhum — só pro log. Nunca cai de volta no grupo de vendas.
async function enviarFaturamento(texto) {
  const grupo = await chatFaturamento();
  if (!grupo) {
    console.log(`[faturamento] grupo não configurado — não enviado: ${texto.replace(/\n/g, ' | ')}`);
    return false;
  }
  await sendTelegram(grupo, texto);
  return true;
}

// Onde /faturamento e /relatorio mes valem: grupo de faturamento e privado do
// dono. Sem a chave configurada, SÓ o privado do dono — ao contrário dos
// pedidos, que valem em qualquer lugar enquanto não são configurados. Aqui o
// vazamento é o risco: faturamento caindo no grupo de vendas é exatamente o
// que este grupo existe pra evitar.
const AVISO_SO_FATURAMENTO = '💰 Esse comando é no grupo de faturamento (ou no privado do dono).';

function podeFaturamento(chatKey, isPrivadoLucas, faturamentoId) {
  if (isPrivadoLucas) return true;
  return !!faturamentoId && String(chatKey) === String(faturamentoId);
}

async function handleSetGrupoFaturamento(chatId, text, from) {
  if (!ehDono(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono pode definir o grupo de faturamento.');
    return;
  }
  const arg = (text || '').trim().split(/\s+/)[1];
  const alvo = arg ? arg.trim() : String(chatId);
  if (!/^-?\d+$/.test(alvo)) {
    await sendTelegram(chatId, 'Uso: /setgrupofaturamento (no grupo desejado) ou /setgrupofaturamento -1001234567890');
    return;
  }
  const ok = await gravarConfig(CONFIG_GRUPO_FATURAMENTO, alvo);
  if (!ok) {
    await sendTelegram(chatId, '⚠️ Não consegui gravar a configuração. Tente de novo em instantes.');
    return;
  }
  await sendTelegram(chatId,
    `✅ Grupo de faturamento definido: \`${alvo}\`\n/faturamento e /relatorio mes passam a valer aqui e no seu privado.\nO resumo automático das 3h (o dia que fechou) vem pra cá.`);
}

// DIA DA LOJA: vira às 3h, não à meia-noite. Tudo entre 3h00 de um dia e 2h59
// do seguinte é o mesmo dia — venda de 1h da manhã do dia 1º ainda é do mês
// que acabou. No banco a mesma regra é a função dia_loja(); aqui é esta.
// Subtrair 3h do instante e pegar a data em São Paulo dá exatamente isso.
const HORA_VIRADA_DIA = 3;

// Dia da loja (ISO YYYY-MM-DD) de um instante. 'en-CA' já devolve nesse
// formato — mais seguro que montar na mão a partir do pt-BR.
function diaLojaISO(instante = new Date()) {
  const t = new Date(new Date(instante).getTime() - HORA_VIRADA_DIA * 3600e3);
  return Number.isNaN(t.getTime()) ? '' : t.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

// "Hoje" do bot inteiro é o dia da loja.
function hojeISO() {
  return diaLojaISO();
}

// Dia da loja anterior a `diaISO` (padrão: hoje). Às 3h, quando o fechamento
// roda, o dia novo já começou — o dia que acabou é este.
function ontemISO(diaISO = hojeISO()) {
  const d = new Date(`${diaISO}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// "09/2026" -> "2026-09-01". Null quando não veio ou não casa.
function parseMesComando(text) {
  const arg = (text || '').trim().split(/\s+/)[1];
  if (!arg) return null;
  const m = arg.match(/^(\d{1,2})\/(\d{4})$/);
  if (!m) return null;
  const mes = parseInt(m[1], 10);
  if (mes < 1 || mes > 12) return null;
  return `${m[2]}-${String(mes).padStart(2, '0')}-01`;
}

// p_ref do mês pedido. A bot_caixa_mes conta os dias ATÉ p_ref: mandar o dia
// 1º fazia um mês passado parecer ter um dia só (média = total do mês,
// projeção errada, dia a dia só com o dia 1º).
//   mês que já acabou -> último dia dele
//   mês atual         -> null (sem data, como o /faturamento normal)
// Mês futuro também vai com o último dia: dá zero, que é a verdade.
function refMesPedido(inicioMesISO, hoje = hojeISO()) {
  if (!inicioMesISO) return null;
  if (inicioMesISO.slice(0, 7) === hoje.slice(0, 7)) return null;
  const [a, m] = inicioMesISO.split('-').map(Number);
  return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
}

// "2026-09-12" ou "12/09" -> "12/09". A RPC pode mandar nos dois formatos.
function diaCurto(valor) {
  const s = String(valor ?? '');
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return iso ? `${iso[3]}/${iso[2]}` : s;
}

// Busca o mês na RPC bot_caixa_mes. Nunca lança: erro vira { erro: texto }.
async function dadosFaturamento(ref) {
  try {
    const body = { p_token: BOT_SYNC_TOKEN };
    // p_ref é DATE (dia da loja): vai a data pura. No resumo das 3h é o dia que
    // acabou — é o que deixa a média e a projeção contarem os dias certos, em
    // vez de incluir o dia que mal começou.
    if (ref) body.p_ref = ref;
    const d = await callRpc('bot_caixa_mes', body);
    if (!d || d.ok === false) return { erro: `⚠️ ${(d && (d.erro || d.msg)) || 'Não consegui consultar o faturamento.'}` };
    return { dados: d };
  } catch (err) {
    console.error('bot_caixa_mes:', err.message);
    return {
      erro: rpcAusente(err.message)
        ? '⚠️ A RPC `bot_caixa_mes` não existe no banco — falta rodar o SQL do faturamento.'
        : '⚠️ Erro ao consultar o faturamento.',
    };
  }
}

// Mês fechado = o período já acabou. "Hoje" e "projeção" não fazem sentido num
// mês passado: hoje seria sempre 0 e a projeção, o próprio total.
// Mês fechado = o mês CALENDÁRIO já acabou. Usa mes_ate, não `ate`: desde que
// a RPC passou a medir período parcial, `ate` é o fim do que foi MEDIDO, e um
// mês corrente parcial seria lido como mês passado.
// `diaFechado` (ISO): o resumo das 3h fecha esse dia — se ele é o último do
// mês, o mês acabou junto com ele.
function mesFechado(d, diaFechado) {
  const ate = String(d.mes_ate ?? d.ate ?? '');
  if (!/^\d{4}-\d{2}-\d{2}/.test(ate)) return false;
  return diaFechado ? ate.slice(0, 10) <= diaFechado : ate.slice(0, 10) < hojeISO();
}

// Total de UM dia, tirado do dia a dia que a própria RPC devolve (mesma
// fonte do total do mês). O `hoje` da RPC não serve às 3h: é o dia que mal
// começou.
function faturamentoDoDia(d, dia) {
  const alvo = diaCurto(dia);
  const it = (Array.isArray(d.dias) ? d.dias : []).find(x => diaCurto(x.dia) === alvo) || {};
  return { total: Number(it.total) || 0, qtd: Number(it.qtd) || 0 };
}

// Período parcial: o registro de comprovantes começou depois do dia 1, então a
// conta não cobre o mês inteiro. Sem isso, uma média de 11 dias apareceria como
// "média do mês" e a projeção sairia de uma base que não existe.
function ehParcial(d) {
  return d.parcial === true;
}

// Cabeçalho do recorte, usado no resumo e no dia a dia: "10/09 a 20/09 (11 dias)".
function rotuloPeriodo(d) {
  const dias = Number(d.dias_contados) || 0;
  const faixa = `${diaCurto(d.de)} a ${diaCurto(d.ate)}`;
  return dias ? `${faixa}* (${dias} dias)` : `${faixa}*`;
}

// A explicação do recorte. Fica de rodapé: é o que responde "por que o total
// está menor do que eu esperava".
function notaParcial(d) {
  return `_Começamos a registrar os comprovantes em ${diaCurto(d.primeiro_registro)}, então este mês ainda não está completo._`;
}

// `opts.dia` (ISO): modo do resumo das 3h — fecha esse dia (que já acabou)
// em vez de mostrar o "hoje" em andamento.
function formatFaturamento(d, opts = {}) {
  const hoje = d.hoje || {};
  const diaFechado = opts.dia || null;
  const fechado = mesFechado(d, diaFechado);
  const parcial = ehParcial(d);
  const linhas = [];

  if (diaFechado) {
    const doDia = faturamentoDoDia(d, diaFechado);
    linhas.push(`💰 *FATURAMENTO · ${escapeMd(diaCurto(diaFechado))}*`);
    linhas.push(`No dia: *R$ ${fmtBR(doDia.total)}* (${doDia.qtd} pagamentos)`);
    linhas.push('');
    if (fechado && !parcial) linhas.push(`📅 *${escapeMd(String(d.mes ?? ''))} fechado*`);
  } else if (fechado) {
    linhas.push(`💰 *FATURAMENTO · ${escapeMd(String(d.mes ?? ''))}*`);
  } else {
    linhas.push(`💰 *FATURAMENTO · ${escapeMd(diaCurto(hojeISO()))}*`);
    linhas.push(`Hoje: *R$ ${fmtBR(hoje.total)}* (${hoje.qtd ?? 0} pagamentos)`);
    linhas.push('');
  }

  if (parcial) {
    linhas.push(`📅 *Período medido: ${rotuloPeriodo(d)}`);
    linhas.push(`Total: *R$ ${fmtBR(d.mes_total)}* (${d.mes_qtd ?? 0} pagamentos)`);
  } else {
    if (!fechado) linhas.push(`📅 *${escapeMd(String(d.mes ?? ''))} até agora*`);
    linhas.push(`Total: *R$ ${fmtBR(d.mes_total)}*`);
  }
  linhas.push(`Média por dia: R$ ${fmtBR(d.media_dia)}`);

  const melhor = d.melhor_dia || {};
  if (melhor.dia) {
    linhas.push(`Melhor dia: ${escapeMd(diaCurto(melhor.dia))} com R$ ${fmtBR(melhor.total)}`);
  }

  // Projeção só com o mês inteiro medido: sem isso ela sairia de uma base
  // parcial e inflaria o número.
  const projecao = Number(d.projecao) || 0;
  if (!fechado && !parcial) linhas.push(`Projeção do mês: R$ ${fmtBR(projecao)}`);

  // Mês anterior zerado (primeiro mês de operação) não vira linha: comparar com
  // nada só ocupa espaço e ainda daria "📈 acima" sempre.
  const anterior = Number(d.mes_anterior) || 0;
  if (anterior > 0) {
    linhas.push('');
    linhas.push(`_Mês passado fechou em R$ ${fmtBR(anterior)}_`);
    // A seta sai num período parcial: 11 dias contra um mês fechado daria
    // "📉 abaixo" sempre, sem a loja ter vendido menos.
    if (!parcial) {
      const comparar = fechado ? Number(d.mes_total) || 0 : projecao;
      linhas.push(comparar >= anterior ? '📈 acima do mês passado' : '📉 abaixo do mês passado');
    }
  }

  if (parcial) {
    linhas.push('');
    linhas.push(notaParcial(d));
  }

  return linhas.join('\n');
}

// /faturamento — resumo do mês. `opts.dia` é o modo do automático das 3h.
async function textoFaturamento(ref, opts = {}) {
  const { dados, erro } = await dadosFaturamento(ref);
  return erro || formatFaturamento(dados, opts);
}

// /relatorio mes — dia a dia. Devolve uma LISTA de mensagens: mês cheio passa
// dos 4096 do Telegram, e a quebra é por linha inteira.
async function textosFaturamentoDetalhe(ref) {
  const { dados, erro } = await dadosFaturamento(ref);
  if (erro) return [erro];

  const dias = Array.isArray(dados.dias) ? dados.dias : [];
  const parcial = ehParcial(dados);
  // Num recorte parcial o cabeçalho diz o período REAL: "SETEMBRO" em cima de
  // uma lista que começa no dia 10 faria o leitor procurar os dias que faltam.
  const cabecalho = parcial
    ? `📅 *Período medido: ${rotuloPeriodo(dados)} · dia a dia*`
    : `📅 *${escapeMd(String(dados.mes ?? '').toUpperCase())} · dia a dia*`;
  const linhas = [cabecalho, ''];
  for (const it of dias) {
    const total = Number(it.total) || 0;
    const qtd = Number(it.qtd) || 0;
    linhas.push(total > 0 || qtd > 0
      ? `${escapeMd(diaCurto(it.dia))} · R$ ${fmtBR(total)} (${qtd})`
      : `${escapeMd(diaCurto(it.dia))} · — sem movimento`);
  }
  linhas.push('');
  linhas.push(`*Total: R$ ${fmtBR(dados.mes_total)} · ${dados.mes_qtd ?? 0} pagamentos*`);
  if (parcial) linhas.push('', notaParcial(dados));
  return splitMessage(linhas.join('\n'));
}

async function handleFaturamento(chatId, text) {
  const tokens = (text || '').trim().split(/\s+/).slice(1);
  const detalhe = tokens.length && /^detalhes?$/i.test(tokens[0]);
  const arg = tokens.find(t => /^\d{1,2}\/\d{4}$/.test(t));
  // parseMesComando lê o 2º token; com "detalhe" na frente, reescreve o texto
  // pra ele achar o mês no lugar certo.
  const ref = arg ? refMesPedido(parseMesComando(`x ${arg}`)) : null;

  if (tokens.length && !detalhe && !arg) {
    await sendTelegram(chatId, 'Uso: /faturamento · /faturamento 09/2026 · /faturamento detalhe');
    return;
  }

  if (detalhe) {
    for (const parte of await textosFaturamentoDetalhe(ref)) await sendTelegram(chatId, parte);
    return;
  }
  await sendTelegram(chatId, await textoFaturamento(ref));
}

// Resumo automático das 3h, só no grupo de faturamento — junto com o
// fechamento, quando o dia da loja vira. Fecha o dia que ACABOU (ontem) e o
// mês dele. Sem grupo configurado não manda nada (não tem pra onde: o
// privado do dono seria spam diário não pedido).
const CRON_FATURAMENTO = '0 3 * * *';

async function enviarFaturamentoDiario(dia = ontemISO()) {
  const grupo = await chatFaturamento();
  if (!grupo) { console.log('faturamento: grupo não configurado, resumo não enviado'); return; }
  await sendTelegram(grupo, await textoFaturamento(dia, { dia }));
}

// ---------------------------------------------------------------------------
// Corrigir comprovante lido errado
//
// Acontece de a foto ser de outra compra e o valor entrar errado no caixa. Até
// aqui só dava pra arrumar por SQL.
//
// SEMPRE PELO ID QUE VEIO DA LISTA: nunca por valor e nunca "o último". Dois
// comprovantes do mesmo valor no dia são comuns, e "o último" muda de alvo
// entre o momento em que a pessoa lê a lista e o momento em que ela digita.
// ---------------------------------------------------------------------------

// Lista numerada do dia, guardada por chat pro /caixa apagar N e /caixa valor N.
// N é a POSIÇÃO na lista; o que viaja pra RPC é o id. Expira junto com a
// memória do processo — o Render reinicia, e aí é só pedir a lista de novo.
const caixaListado = new Map(); // chatKey -> { at, data, itens: [{id, hora, valor}] }

const CAIXA_LISTA_MS = 30 * 60 * 1000;

function guardarListaCaixa(chatId, data, itens) {
  caixaListado.set(String(chatId), { at: Date.now(), data, itens });
}

// Resolve "N" na lista guardada. Devolve { erro } ou { item }.
function itemDaLista(chatId, n) {
  const l = caixaListado.get(String(chatId));
  if (!l || Date.now() - l.at > CAIXA_LISTA_MS) {
    return { erro: '⏳ Não tenho a lista aberta aqui. Mande `/caixa corrigir` primeiro.' };
  }
  const item = l.itens[n - 1];
  if (!item) {
    return { erro: `❌ Não existe o número ${n} na lista. Mande \`/caixa corrigir\` pra ver de novo.` };
  }
  return { item, data: l.data };
}

// Busca os comprovantes de um dia (RPC bot_comprovantes_dia). Nunca lança.
async function comprovantesDoDia(data) {
  try {
    const body = { p_token: BOT_SYNC_TOKEN };
    if (data) body.p_data = data;
    const d = await callRpc('bot_comprovantes_dia', body);
    if (!d || d.ok === false) return { erro: `⚠️ ${(d && (d.erro || d.msg)) || 'Não consegui listar os comprovantes.'}` };
    return { dados: d };
  } catch (err) {
    console.error('bot_comprovantes_dia:', err.message);
    return {
      erro: rpcAusente(err.message)
        ? '⚠️ A RPC `bot_comprovantes_dia` não existe no banco — falta rodar o SQL da correção.'
        : '⚠️ Erro ao listar os comprovantes.',
    };
  }
}

async function handleCaixaCorrigir(chatId, data) {
  const { dados, erro } = await comprovantesDoDia(data);
  if (erro) { await sendTelegram(chatId, erro); return; }

  const itens = (Array.isArray(dados.itens) ? dados.itens : [])
    .filter(it => it && it.id != null)
    .map(it => ({ id: String(it.id), hora: String(it.hora ?? ''), valor: Number(it.valor) || 0 }));

  const dia = dados.dia || dados.data || (data ? diaCurto(data) : 'HOJE');
  if (!itens.length) {
    await sendTelegram(chatId, `💵 *COMPROVANTES DE ${escapeMd(String(dia).toUpperCase())}*\n\nNenhum comprovante registrado.`);
    return;
  }

  guardarListaCaixa(chatId, data, itens);

  const linhas = [`💵 *COMPROVANTES DE ${escapeMd(String(dia).toUpperCase())}*`, ''];
  itens.forEach((it, i) => {
    linhas.push(`${i + 1} · ${escapeMd(it.hora)} · R$ ${fmtBR(it.valor)}`);
  });
  linhas.push('', `_Apagar: /caixa apagar 1 · Corrigir valor: /caixa valor 1 235_`);
  await sendTelegram(chatId, linhas.join('\n'));
}

// Depois de mexer, o total do dia tem que sair na mesma mensagem: é ele que
// diz se a correção resolveu.
async function totalDoDia(data) {
  const { dados } = await comprovantesDoDia(data);
  if (!dados) return null;
  const qtd = Number(dados.comprovantes_qtd ?? (Array.isArray(dados.itens) ? dados.itens.length : 0)) || 0;
  const total = Number(dados.comprovantes_total ?? 0) || 0;
  return `Novo total do dia: *R$ ${fmtBR(total)}* (${qtd} comprovantes)`;
}

async function handleCaixaApagar(chatId, n, from) {
  if (!podeMarcarAtacado(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono e o Rodrigo podem mexer nos comprovantes.');
    return;
  }
  const { item, data, erro } = itemDaLista(chatId, n);
  if (erro) { await sendTelegram(chatId, erro); return; }

  let r = null;
  try {
    r = await callRpc('bot_comprovante_apagar', { p_token: BOT_SYNC_TOKEN, p_id: item.id });
  } catch (err) {
    console.error('bot_comprovante_apagar:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_comprovante_apagar` não existe no banco — falta rodar o SQL da correção.'
      : '⚠️ Erro ao apagar o comprovante.');
    return;
  }
  if (!r || r.ok === false) {
    await sendTelegram(chatId, `⚠️ ${(r && (r.erro || r.msg)) || 'Não consegui apagar esse comprovante.'}`);
    return;
  }

  // A lista guardada acabou de ficar velha: as posições mudaram.
  caixaListado.delete(String(chatId));
  const linhas = [`🗑️ Apagado: ${escapeMd(item.hora)} · R$ ${fmtBR(item.valor)}`];
  const total = await totalDoDia(data);
  if (total) linhas.push(total);
  await sendTelegram(chatId, linhas.join('\n'));
}

async function handleCaixaValor(chatId, n, valor, from) {
  if (!podeMarcarAtacado(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono e o Rodrigo podem mexer nos comprovantes.');
    return;
  }
  const { item, data, erro } = itemDaLista(chatId, n);
  if (erro) { await sendTelegram(chatId, erro); return; }

  let r = null;
  try {
    r = await callRpc('bot_comprovante_valor', {
      p_token: BOT_SYNC_TOKEN, p_id: item.id, p_valor: valor,
    });
  } catch (err) {
    console.error('bot_comprovante_valor:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_comprovante_valor` não existe no banco — falta rodar o SQL da correção.'
      : '⚠️ Erro ao corrigir o valor.');
    return;
  }
  if (!r || r.ok === false) {
    await sendTelegram(chatId, `⚠️ ${(r && (r.erro || r.msg)) || 'Não consegui corrigir esse comprovante.'}`);
    return;
  }

  // O valor mudou; a hora e o id não. Atualiza a lista em vez de jogar fora:
  // corrigir dois seguidos é comum.
  item.valor = valor;
  const linhas = [
    `✏️ Corrigido: ${escapeMd(item.hora)} · R$ ${fmtBR(r.valor_anterior ?? item.valor)} → *R$ ${fmtBR(valor)}*`,
  ];
  const total = await totalDoDia(data);
  if (total) linhas.push(total);
  await sendTelegram(chatId, linhas.join('\n'));
}

// "235", "235.00", "235,00" -> 235. Null quando não é valor.
function parseValorArg(txt) {
  const v = parseFloat(String(txt ?? '').replace(',', '.'));
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
}

// ---------------------------------------------------------------------------
// Lembrete mensal dos chips (dia 20, 10:00)
//
// O Telegram não deixa o bot listar os grupos em que está, então os destinos
// são esta lista de ids conhecidos. Os dois grupos novos vêm da config, e não
// hardcoded, pra que um grupo reconfigurado entre sozinho no lembrete.
//
// DISPARA UMA VEZ SÓ: a data do último envio fica gravada na config, então
// reinício do Render no dia 20 não repete a mensagem. O cron roda de hora em
// hora (não só às 10:00) porque o contrário também é problema: se o serviço
// estiver dormindo ou em deploy exatamente às 10:00, o node-cron não dispara
// atrasado e o lembrete se perde por um MÊS. Da segunda hora em diante a trava
// faz o disparo virar no-op.
// ---------------------------------------------------------------------------

const LEMBRETE_CHIPS = '📱 *Recarregar os CHIPS de telefone!!!*';
const CONFIG_LEMBRETE_CHIPS = 'bot_lembrete_chips';
const CRON_LEMBRETE_CHIPS = '0 10-23 20 * *';

// Espelho em memória da data gravada. Segura a repetição de hora em hora
// mesmo quando a config não pode ser gravada (chave fora da lista branca, banco
// fora do ar): aí o pior caso é repetir depois de um restart, não 14 vezes.
let lembreteChipsEnviado = '';

// Todos os destinos conhecidos, sem repetir. O privado do dono entra junto: é
// o único que não é grupo, e o dono também precisa do lembrete.
async function destinosLembrete() {
  const ids = [
    ADMIN_USER_ID,
    ...(await gruposVendas()),
    REPOSICAO_CHAT_ID,
    await chatPedidos(),
    await chatFaturamento(),
  ];
  return [...new Set(ids.map(x => String(x || '').trim()).filter(Boolean))];
}

// Manda pra todos. Uma falha não derruba as outras — perder um destino é ruim,
// perder os cinco por causa de um é pior.
async function enviarParaTodos(texto) {
  const destinos = await destinosLembrete();
  const ok = [];
  for (const destino of destinos) {
    try {
      await sendTelegram(destino, texto);
      ok.push(destino);
    } catch (err) {
      console.error(`lembrete: falhou para ${destino}:`, err.message);
    }
  }
  return { destinos, ok };
}

// Roda de hora em hora no dia 20; só o primeiro do dia manda de verdade.
async function enviarLembreteChips() {
  const hoje = hojeISO();
  if (lembreteChipsEnviado === hoje) return false;

  // A config é a trava que sobrevive a restart; a memória sozinha não sabe o
  // que uma instância anterior já fez.
  const gravado = (await lerConfig(CONFIG_LEMBRETE_CHIPS)).trim();
  if (gravado === hoje) { lembreteChipsEnviado = hoje; return false; }

  const { destinos, ok } = await enviarParaTodos(LEMBRETE_CHIPS);
  // Marca ANTES de conferir se gravou: o que não pode acontecer é mandar de
  // novo daqui a uma hora porque a escrita falhou.
  lembreteChipsEnviado = hoje;
  const gravou = await gravarConfig(CONFIG_LEMBRETE_CHIPS, hoje);
  if (!gravou) {
    console.error(`lembrete chips: não consegui gravar ${CONFIG_LEMBRETE_CHIPS} — a trava vale só até o próximo restart`);
  }
  console.log(`lembrete chips enviado para ${ok.length}/${destinos.length} destinos`);
  return true;
}

// /lembrete-teste — dispara na hora, pra conferir os destinos sem esperar o
// dia 20. NÃO mexe na trava: testar no dia 20 não pode cancelar o lembrete
// de verdade.
async function handleLembreteTeste(chatId, from) {
  if (!ehDono(from && from.id)) return;
  const { destinos, ok } = await enviarParaTodos(LEMBRETE_CHIPS);
  const falhas = destinos.filter(d => !ok.includes(d));
  const linhas = [`🧪 Lembrete de teste enviado para *${ok.length}* de ${destinos.length} destino(s).`];
  if (falhas.length) linhas.push(`⚠️ Não entregou em: ${falhas.map(d => `\`${d}\``).join(', ')}`);
  linhas.push('_A trava do dia 20 não foi tocada._');
  await sendTelegram(chatId, linhas.join('\n'));
}

// ---------------------------------------------------------------------------
// /traduzir — lista do fornecedor -> formato do grupo de REPOSIÇÃO
//
// O pedido volta do fornecedor com o modelo abreviado ("V500", "ICE KING 40k")
// e o sabor escrito de qualquer jeito ("apppe peach ice"). O bot de estoque só
// entende o nome exato, então hoje alguém digita tudo de novo à mão — que é
// onde nascem os erros.
//
// SÓ TRADUZ TEXTO: não dá entrada, não mexe em estoque, não registra nada. A
// entrada continua acontecendo quando alguém cola o resultado no grupo de
// REPOSIÇÃO. Isso é de propósito: o passo de conferir antes de colar é o que
// segura um nome traduzido errado.
//
// LEITURA sem depender de asterisco, dois-pontos ou emoji — nem sempre estão
// lá. Linha que COMEÇA COM NÚMERO é sabor (o número é a quantidade); qualquer
// outra linha é o MODELO, e vale até aparecer o próximo.
// ---------------------------------------------------------------------------

const CONFIG_GRUPO_TRADUCAO = 'telegram_grupo_traducao';

async function chatTraducao() {
  return (await lerConfig(CONFIG_GRUPO_TRADUCAO)).trim();
}

// Onde /traduzir vale: grupo de tradução, grupo de pedidos e privado do dono.
function podeTraduzir(chatKey, isPrivadoLucas, traducaoId, pedidosId) {
  if (isPrivadoLucas) return true;
  if (traducaoId && String(chatKey) === String(traducaoId)) return true;
  return !!pedidosId && String(chatKey) === String(pedidosId);
}

async function handleSetGrupoTraducao(chatId, text, from) {
  if (!ehDono(from && from.id)) {
    await sendTelegram(chatId, '⛔ Só o dono pode definir o grupo de tradução.');
    return;
  }
  const arg = (text || '').trim().split(/\s+/)[1];
  const alvo = arg ? arg.trim() : String(chatId);
  if (!/^-?\d+$/.test(alvo)) {
    await sendTelegram(chatId, 'Uso: /setgrupotraducao (no grupo desejado) ou /setgrupotraducao -1001234567890');
    return;
  }
  const ok = await gravarConfig(CONFIG_GRUPO_TRADUCAO, alvo);
  if (!ok) {
    await sendTelegram(chatId, '⚠️ Não consegui gravar a configuração. Tente de novo em instantes.');
    return;
  }
  await sendTelegram(chatId,
    `✅ Grupo de tradução definido: \`${alvo}\`\nCole a lista do fornecedor aqui que eu devolvo no formato da reposição — nem precisa do /traduzir.`);
}

// A lista raramente chega com um item por linha: colada do WhatsApp pro
// Telegram, as quebras se perdem e vira "2 grape ice 2 strawberry banana 2
// pineapple mango" tudo junto — às vezes com o modelo na frente, separado por
// dois-pontos. Por isso a leitura é por TRECHO, não por linha.

// Todos os pares "número + texto" de um trecho. O lookahead é quem fecha o
// sabor: ele termina onde começa o próximo número, ou no fim do trecho.
// `[^\d]+?` de propósito — sabor com número no meio quebraria a conta, e é
// preferível não reconhecer a picotar errado.
const RE_PARES_ITEM = /(\d+)\s+([^\d]+?)(?=\s+\d+\s|\s*$)/g;

// Começa com número, com ou sem marcador na frente: é linha de itens.
const RE_COMECA_NUMERO = /^[•*\-–—]?\s*\d/;
// Marcador sem número: "• grape ice".
const RE_SO_BULLET = /^[•*\-–—]\s*(\S.*)$/;

// Formatação do Telegram sai antes de qualquer decisão: "*V500:*" tem que ser
// lido igual a "V500:".
function limparFormatacao(linha) {
  return String(linha || '').replace(/[*_`]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Tira só lixo das PONTAS. O "+" fica: em "2 peach + 2 cherry strazz" ele faz
// parte do nome do primeiro sabor.
function limparSabor(s) {
  return String(s || '').replace(/^[\s.\-–—•]+/, '').replace(/[\s.\-–—•]+$/, '').trim();
}

// Tira marcador e dois-pontos do fim do nome do modelo.
function limparModelo(linha) {
  return limparNome(String(linha).replace(/^[•*\-–—]\s*/, '')).replace(/\s*:\s*$/, '').trim();
}

// Extrai os pares de um trecho e pendura no modelo corrente. Sem modelo, o
// trecho é descartado: não dá pra dizer de que produto ele é.
function itensDoTrecho(trecho, modelo) {
  if (!modelo) return [];
  const achados = [];
  // Regex nova a cada chamada: `g` compartilhado guarda lastIndex entre
  // chamadas e faria a segunda linha começar do meio.
  const re = new RegExp(RE_PARES_ITEM.source, 'g');
  let m;
  while ((m = re.exec(trecho)) !== null) {
    const qtd = parseInt(m[1], 10);
    const sabor = limparSabor(m[2]);
    if (qtd > 0 && sabor) achados.push({ modelo, sabor, qtd });
  }
  return achados;
}

// Devolve [{ modelo, sabor, qtd }]. Sabor antes do primeiro modelo é
// descartado: sem modelo não dá pra dizer de que produto ele é.
function parseListaTraducao(texto) {
  const itens = [];
  let modelo = null;

  for (const bruta of String(texto || '').split('\n')) {
    const linha = limparFormatacao(bruta);
    if (!linha || RE_SEPARADOR.test(linha)) continue;
    // Ruído ANTES de tudo: "PROMOÇÃO: leve 10 por R$ 250" tem dois-pontos e
    // viraria um modelo com um item de 10 unidades.
    if (ehRuidoFornecedor(linha, RE_BULLET.test(linha))) continue;

    // "BC10k TOUCH: 2 blueberry 2 OMG" — modelo e itens na mesma linha. Só
    // vale quando o que vem antes dos dois-pontos não começa com número.
    const corte = linha.indexOf(':');
    if (corte > 0) {
      const antes = linha.slice(0, corte).trim();
      const depois = linha.slice(corte + 1).trim();
      if (antes && !RE_COMECA_NUMERO.test(antes)) {
        const nome = limparModelo(antes);
        if (nome) modelo = nome;
        if (depois) itens.push(...itensDoTrecho(depois, modelo));
        continue;
      }
    }

    if (RE_COMECA_NUMERO.test(linha)) {
      itens.push(...itensDoTrecho(linha, modelo));
      continue;
    }

    // Bullet sem número embaixo de um modelo: sabor de quantidade 1. É a
    // exceção da regra acima — "• grape ice" logo abaixo de um modelo é sabor,
    // não um modelo novo.
    const mBullet = modelo && linha.match(RE_SO_BULLET);
    if (mBullet) {
      const sabor = limparSabor(limparNome(mBullet[1]));
      if (sabor) itens.push({ modelo, sabor, qtd: 1 });
      continue;
    }

    // Sobrou: linha inteira é nome de modelo — mesmo com número no meio
    // ("BC10k TOUCH", "V300 slim").
    const nome = limparModelo(linha);
    if (nome) modelo = nome;
  }
  return itens;
}

// Quebra as linhas em blocos de código de até `max`, sem cortar um item.
// Bloco de código porque no celular um toque copia o conteúdo inteiro — e o
// ponto do comando é justamente colar no outro grupo.
function blocosCodigo(linhas, max = 3800) {
  const blocos = [];
  let buf = [];
  let tam = 0;
  for (const linha of linhas) {
    // +1 da quebra de linha, +8 da cerca ```\n ... \n```
    if (buf.length && tam + linha.length + 1 + 8 > max) {
      blocos.push('```\n' + buf.join('\n') + '\n```');
      buf = []; tam = 0;
    }
    buf.push(linha);
    tam += linha.length + 1;
  }
  if (buf.length) blocos.push('```\n' + buf.join('\n') + '\n```');
  return blocos;
}

const USO_TRADUZIR =
  'Cole a lista do fornecedor junto com o comando:\n\n`/traduzir`\n`V500:`\n`2 green apple`\n`1 grape ice`';

async function handleTraduzir(chatId, texto) {
  const itens = parseListaTraducao(texto);
  if (!itens.length) {
    await sendTelegram(chatId, `🤔 Não achei nenhum item nessa lista.\n${USO_TRADUZIR}`);
    return;
  }

  let r = null;
  try {
    r = await callRpc('bot_traduzir_lista', { p_token: BOT_SYNC_TOKEN, p_itens: itens });
  } catch (err) {
    console.error('bot_traduzir_lista:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_traduzir_lista` não existe no banco — falta rodar o SQL da tradução.'
      : '⚠️ Erro ao traduzir a lista. Tente de novo em instantes.');
    return;
  }
  if (!r || r.ok === false) {
    await sendTelegram(chatId, `⚠️ ${(r && (r.erro || r.msg)) || 'Não consegui traduzir a lista.'}`);
    return;
  }

  const reconhecidos = Array.isArray(r.itens) ? r.itens : [];
  const faltantes = Array.isArray(r.faltantes) ? r.faltantes : [];

  // Cabeçalho, blocos e rodapé saem em mensagens SEPARADAS: no Telegram um
  // toque no bloco de código copia a mensagem toda, então tudo que não for
  // lista de colar tem que ficar fora dele.
  if (reconhecidos.length) {
    const casaram = Number(r.casaram ?? reconhecidos.length) || 0;
    const unidades = Number(r.unidades) || 0;
    await sendTelegram(chatId,
      `✅ *Lista pronta para o grupo de reposição*\n_${casaram} itens · ${unidades} unidades_`);

    for (const bloco of blocosCodigo(reconhecidos.map(it => String(it.linha ?? '')).filter(Boolean))) {
      await sendTelegram(chatId, bloco);
    }
  }

  const rodape = [];
  if (reconhecidos.length) rodape.push('_Copie o bloco acima e cole no grupo de REPOSIÇÃO._');
  if (faltantes.length) {
    if (rodape.length) rodape.push('');
    rodape.push('⚠️ *Não reconheci estes (confira o nome ou cadastre o produto):*');
    for (const f of faltantes) {
      rodape.push(`${f.qtd ?? 1} ${escapeMd(String(f.modelo ?? ''))} · ${escapeMd(String(f.sabor ?? ''))}`);
    }
  }
  if (!reconhecidos.length && !faltantes.length) {
    rodape.push('🤔 A lista foi lida, mas nenhum item voltou traduzido. Confira os nomes.');
  }
  if (rodape.length) await sendTelegram(chatId, rodape.join('\n'));
}

// ---------------------------------------------------------------------------
// Grupo de ATUALIZAÇÕES — lista de tarefas da equipe
//
// Pedidos como "atualizar foto no site" se perdiam no meio das conversas. Aqui
// cada um vira uma tarefa numerada, e a lista de pendentes fica SEMPRE fixada
// no topo do grupo: é ela que a equipe olha, não o histórico.
//
// Tudo passa pelas RPCs bot_tarefa_* / bot_tarefas_*: o bot não guarda tarefa
// nenhuma, só o texto da última mensagem fixada (pra não editar à toa).
//
// Listas e confirmações saem em HTML (negrito no número, itálico no "há
// quanto tempo"). O texto das tarefas é digitado pela equipe, então TODO ele
// passa por escHtml: um "<" ou "&" solto derrubaria o envio. HTML e não
// Markdown porque no HTML só esses três caracteres são especiais — "_" e "*"
// passam como estão. Avisos sem texto de tarefa continuam em texto puro.
// ---------------------------------------------------------------------------

const TAREFA_CMDS = new Set(['/nova', '/lista', '/feito', '/reabrir', '/apagar', '/feitas', '/instrucoes']);
const CRON_LEMBRETE_TAREFAS = '0 10-23 * * *';
const LIMITE_TELEGRAM = 4096;

const INSTRUCOES_TAREFAS = [
  '📋 COMO USAR O GRUPO DE ATUALIZAÇÕES',
  '',
  '/nova <texto> → anota uma tarefa. Ex: /nova trocar foto do V500 no site',
  'Várias de uma vez: uma por linha, no mesmo /nova',
  'Responder uma mensagem com /nova → transforma aquela mensagem em tarefa',
  '/lista → mostra o que está pendente',
  '/feito <número> → marca como concluída. Dá para várias: /feito 12 15 18',
  '/feitas → mostra as últimas concluídas',
  '/reabrir <número> → volta uma tarefa para a lista',
  '/apagar <número> → remove uma tarefa criada por engano',
  '',
  'A lista atualizada fica sempre fixada no topo do grupo.',
].join('\n');

const RODAPE_TAREFAS = '✅ Concluir: /feito 1   ➕ Nova: /nova texto';

// Chamada crua à API do Telegram: devolve o JSON ({ ok, result, description })
// em vez de lançar, porque aqui o motivo da falha decide o que fazer (editar
// deu "not modified" = sucesso; mensagem sumiu = manda outra).
async function telegramApi(metodo, corpo) {
  const fetch = (await import('node-fetch')).default;
  try {
    const resp = await fetch(`${TELEGRAM_API}/${metodo}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo),
    });
    const texto = await resp.text();
    let data = null;
    try { data = texto ? JSON.parse(texto) : null; } catch (_) { /* não-JSON */ }
    if (!data) data = { ok: resp.ok, description: texto.slice(0, 200) };
    if (!resp.ok) data.ok = false;
    return data;
  } catch (err) {
    return { ok: false, description: semToken(err.message) };
  }
}

function escHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Volta do HTML pro texto que a pessoa leria — só pro reenvio de emergência.
function htmlParaTexto(html) {
  return String(html).replace(/<\/?[bi]>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// Quebra nos blocos (linha em branco entre tarefas), nunca no meio de uma
// tarefa. Se o Telegram recusar o HTML, manda o mesmo conteúdo sem formatação
// em vez de ficar mudo.
async function enviarHtml(chatId, html) {
  for (const parte of dividirBlocos(String(html).split('\n\n'))) {
    const r = await telegramApi('sendMessage', { chat_id: chatId, text: parte, parse_mode: 'HTML' });
    if (r.ok) continue;
    console.error(`tarefas: sendMessage HTML falhou: ${r.description || ''}`);
    const r2 = await telegramApi('sendMessage', { chat_id: chatId, text: htmlParaTexto(parte) });
    if (!r2.ok) console.error(`tarefas: sendMessage texto puro falhou: ${r2.description || ''}`);
  }
}

async function enviarTextoPuro(chatId, texto) {
  for (const parte of splitMessage(texto)) {
    const r = await telegramApi('sendMessage', { chat_id: chatId, text: parte });
    if (!r.ok) console.error(`tarefas: sendMessage falhou: ${r.description || ''}`);
  }
}

// --- Qual é o grupo --------------------------------------------------------

// O webhook pergunta isso em TODA mensagem: cache curto, como o lerConfig.
let cacheGrupoTarefas = null; // { at, grupo }

async function estadoTarefas(grava) {
  const body = { p_token: BOT_SYNC_TOKEN };
  if (grava) Object.assign(body, grava);
  const d = await callRpc('bot_tarefas_estado', body);
  if (!d || d.ok === false) throw new Error((d && d.erro) || 'bot_tarefas_estado falhou');
  const grupo = d.grupo == null ? '' : String(d.grupo).trim();
  cacheGrupoTarefas = { at: Date.now(), grupo };
  return { grupo, msgFixada: d.msg_fixada == null ? null : Number(d.msg_fixada) };
}

// Nunca lança: banco fora do ar = grupo desconhecido (e o bot fica quieto lá).
async function chatAtualizacoes() {
  if (cacheGrupoTarefas && Date.now() - cacheGrupoTarefas.at < CONFIG_TTL_MS) return cacheGrupoTarefas.grupo;
  try {
    return (await estadoTarefas()).grupo;
  } catch (err) {
    console.error('bot_tarefas_estado:', err.message);
    cacheGrupoTarefas = { at: Date.now(), grupo: '' };
    return '';
  }
}

async function handleSetGrupoAtualizacoes(chatId, text, from) {
  if (!ehDono(from && from.id)) return;
  const arg = (text || '').trim().split(/\s+/)[1];
  const alvo = arg ? arg.trim() : String(chatId);
  if (!/^-?\d+$/.test(alvo)) {
    await enviarTextoPuro(chatId, 'Uso: /setgrupoatualizacoes (no grupo desejado) ou /setgrupoatualizacoes -1001234567890');
    return;
  }
  try {
    await estadoTarefas({ p_grupo: Number(alvo) });
  } catch (err) {
    console.error('bot_tarefas_estado (gravar):', err.message);
    await enviarTextoPuro(chatId, '⚠️ Não consegui gravar o grupo de atualizações. Tente de novo em instantes.');
    return;
  }
  // Grupo novo: a fixada antiga (se houver) é de outro chat.
  ultimaFixada = null;
  await enviarTextoPuro(chatId, `✅ Grupo de atualizações definido: ${alvo}\nMande /instrucoes para ver como usar.`);
  await atualizarFixadaAvisando(chatId);
}

// --- Formatação ------------------------------------------------------------

// Tarefa com várias linhas vira uma só na lista: a lista é pra bater o olho.
function textoUmaLinha(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

// Dia da loja (YYYY-MM-DD) de um timestamp — mesma régua do "hoje".
function diaSP(iso) {
  return iso ? diaLojaISO(iso) : '';
}

// "hoje", "ontem", "há 3 dias". Por DIA e não por hora de propósito: a lista
// fixada só é reescrita quando algo muda, e "há 2 h" envelheceria errado.
function haQuanto(iso, hoje = hojeISO()) {
  const dia = diaSP(iso);
  if (!dia) return '';
  const dias = Math.round((Date.parse(hoje) - Date.parse(dia)) / 864e5);
  if (dias <= 0) return 'hoje';
  if (dias === 1) return 'ontem';
  return `há ${dias} dias`;
}

// Bloco HTML de uma tarefa: número em negrito, texto, e embaixo, em itálico,
// há quanto tempo foi anotada e por quem.
//   <b>12.</b> Trocar foto do V500
//   <i>anotada hoje · Dedé</i>
function blocoTarefa(t, hoje) {
  const ha = haQuanto(t.criado_em, hoje);
  const quando = ha === 'hoje' || ha === 'ontem' ? `anotada ${ha}` : ha;
  const meta = [quando, t.criado_por].filter(Boolean).join(' · ');
  return `<b>${escHtml(t.id)}.</b> ${escHtml(textoUmaLinha(t.texto))}${meta ? `\n<i>${escHtml(meta)}</i>` : ''}`;
}

// Cabeçalho + blocos + rodapé (linha em branco entre cada um), cortando
// blocos do fim até caber no limite do Telegram.
function montarComCorte(cabecalho, blocos, rodape, max = LIMITE_TELEGRAM) {
  const juntar = (bs, resto) => [cabecalho, ...bs, ...(resto ? [resto] : []), rodape].join('\n\n');
  let texto = juntar(blocos);
  if (texto.length <= max) return texto;
  for (let n = blocos.length - 1; n >= 0; n--) {
    texto = juntar(blocos.slice(0, n), `<i>... e mais ${blocos.length - n} (use /lista)</i>`);
    if (texto.length <= max) return texto;
  }
  return texto.slice(0, max);
}

const SEM_PENDENTES = '✅ <b>Nenhuma atualização pendente</b>';

function cabecalhoPendentes(n) {
  return `📋 <b>ATUALIZAÇÕES PENDENTES</b> (${n})`;
}

function textoFixada(pendentes, hoje = hojeISO(), max = LIMITE_TELEGRAM) {
  if (!pendentes.length) return SEM_PENDENTES;
  return montarComCorte(
    cabecalhoPendentes(pendentes.length),
    pendentes.map(t => blocoTarefa(t, hoje)),
    RODAPE_TAREFAS,
    max,
  );
}

// "Fulano" — só o primeiro nome, que é como a equipe se chama no grupo.
function primeiroNome(from) {
  if (!from) return 'alguém';
  return (from.first_name || '').trim().split(/\s+/)[0] || (from.username ? `@${from.username}` : 'alguém');
}

// "/feito 12 15, #18" -> [12, 15, 18], sem repetir.
function parseNumerosTarefa(texto) {
  const resto = String(texto || '').replace(/^\/\S+/, '');
  const ids = (resto.match(/\d+/g) || []).map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  return [...new Set(ids)];
}

function textoDoComando(texto) {
  return String(texto || '').replace(/^\/\S+[ \t]*/, '').trim();
}

// --- Lista fixada ----------------------------------------------------------

// Último texto que ESTA instância pôs na fixada. Só serve pra não editar à
// toa; depois de um restart é null, e aí o "message is not modified" do
// Telegram cobre o caso.
let ultimaFixada = null; // { grupo, msgId, texto }

// Uma atualização por vez: dois comandos juntos, sem isto, veriam os dois
// "não tem fixada" e mandariam duas listas.
let filaFixada = Promise.resolve();

function atualizarFixada() {
  const rodada = filaFixada.then(atualizarFixadaAgora, atualizarFixadaAgora);
  filaFixada = rodada.catch(() => {});
  return rodada;
}

// Devolve { ok, aviso? }. Nunca lança.
async function atualizarFixadaAgora() {
  try {
    const { grupo, msgFixada } = await estadoTarefas();
    if (!grupo) return { ok: false, aviso: '' };

    const d = await callRpc('bot_tarefa_lista', { p_token: BOT_SYNC_TOKEN });
    const pendentes = (d && Array.isArray(d.pendentes)) ? d.pendentes : [];
    const texto = textoFixada(pendentes);

    if (msgFixada) {
      if (ultimaFixada && ultimaFixada.grupo === grupo && ultimaFixada.msgId === msgFixada && ultimaFixada.texto === texto) {
        return { ok: true };
      }
      const r = await telegramApi('editMessageText', { chat_id: grupo, message_id: msgFixada, text: texto, parse_mode: 'HTML' });
      if (r.ok || /message is not modified/i.test(r.description || '')) {
        ultimaFixada = { grupo, msgId: msgFixada, texto };
        return { ok: true };
      }
      console.log(`tarefas: não deu pra editar a fixada ${msgFixada} (${r.description || '?'}) — mandando outra`);
    }

    const env = await telegramApi('sendMessage', { chat_id: grupo, text: texto, parse_mode: 'HTML', disable_notification: true });
    const novoId = env.ok && env.result && env.result.message_id;
    if (!novoId) {
      console.error(`tarefas: não consegui mandar a lista no grupo: ${env.description || '?'}`);
      return { ok: false, aviso: '⚠️ Não consegui publicar a lista no grupo de atualizações.' };
    }
    // Grava ANTES de fixar: se fixar falhar, a próxima rodada ainda edita esta
    // mensagem em vez de mandar mais uma.
    await estadoTarefas({ p_grupo: Number(grupo), p_msg_fixada: novoId });
    ultimaFixada = { grupo, msgId: novoId, texto };

    const pin = await telegramApi('pinChatMessage', { chat_id: grupo, message_id: novoId, disable_notification: true });
    if (!pin.ok) {
      console.error(`tarefas: não consegui fixar: ${pin.description || '?'}`);
      return { ok: true, aviso: '⚠️ Não consegui fixar a lista no topo — o bot precisa ser administrador do grupo (com permissão de fixar mensagens).' };
    }
    return { ok: true };
  } catch (err) {
    console.error('tarefas: atualizar fixada:', err.message);
    return { ok: false, aviso: '' };
  }
}

// Depois de um comando: atualiza a fixada e, se algo deu errado de um jeito
// que alguém precisa resolver (bot sem permissão), avisa quem mandou.
async function atualizarFixadaAvisando(chatId) {
  const r = await atualizarFixada();
  if (r && r.aviso) await enviarTextoPuro(chatId, r.aviso);
}

// --- Comandos --------------------------------------------------------------

// RPC que responde { ok:false, erro } ou lança: devolve { d } ou { erro }.
async function rpcTarefa(fn, body) {
  try {
    const d = await callRpc(fn, { p_token: BOT_SYNC_TOKEN, ...body });
    if (!d || d.ok === false) return { erro: (d && (d.erro || d.msg)) || 'não deu certo' };
    return { d };
  } catch (err) {
    console.error(`${fn}:`, err.message);
    return {
      erro: rpcAusente(err.message)
        ? `a função ${fn} não existe no banco — falta rodar o SQL das tarefas`
        : 'erro ao falar com o banco, tente de novo em instantes',
    };
  }
}

const MAX_TAREFAS_POR_MSG = 20;

// Cada linha vira uma tarefa: "/nova a\n/nova b" eram DUAS, e viravam uma só
// com "/nova b" no meio do texto. Tira de cada linha o "/nova" repetido e o
// marcador de lista ("-", "•", "*", "#", "1.", "1)"). O "1." só sai com
// espaço depois, pra "2.5k" não perder o número.
function linhasTarefa(texto) {
  return String(texto || '').split('\n')
    .map(l => l.trim()
      .replace(/^\/nova(@\S+)?(?=\s|$)/i, '').trim()
      .replace(/^(?:[-•*#]|\d+[.)](?=\s|$))\s*/, '').trim())
    .filter(Boolean);
}

async function handleNovaTarefa(chatId, msg, text) {
  let linhas = linhasTarefa(textoDoComando(text));
  const resp = msg.reply_to_message;
  if (!linhas.length && resp) linhas = linhasTarefa(resp.text || resp.caption || '');
  if (!linhas.length) {
    await enviarTextoPuro(chatId, 'Escreva a tarefa depois do comando. Ex: /nova trocar foto do V500 no site\n(ou responda uma mensagem com /nova)');
    return;
  }
  const excedentes = Math.max(0, linhas.length - MAX_TAREFAS_POR_MSG);
  linhas = linhas.slice(0, MAX_TAREFAS_POR_MSG);

  const from = msg.from || {};
  const criadas = [];
  let falha = '';
  // Uma chamada por linha, na ordem. Se uma falhar, para ali: as de baixo
  // ficam de fora e a resposta diz quais entraram.
  for (const texto of linhas) {
    const { d, erro } = await rpcTarefa('bot_tarefa_nova', {
      p_texto: texto, p_autor: primeiroNome(from), p_autor_id: from.id ?? null,
    });
    if (erro) { falha = erro; break; }
    criadas.push({ id: d.id, texto });
  }

  // Blocos separados por linha em branco: confirmação, depois os avisos.
  const saida = [];
  if (criadas.length === 1) {
    saida.push(`📌 <b>Tarefa ${escHtml(criadas[0].id)} anotada</b>\n${escHtml(criadas[0].texto)}`);
  } else if (criadas.length > 1) {
    saida.push([`📌 <b>${criadas.length} tarefas anotadas</b>`,
      ...criadas.map(t => `<b>${escHtml(t.id)}.</b> ${escHtml(t.texto)}`)].join('\n'));
  }
  if (falha) {
    const faltou = linhas.length - criadas.length;
    saida.push(escHtml(criadas.length
      ? `⚠️ ${faltou} não ${faltou === 1 ? 'foi anotada' : 'foram anotadas'}: ${falha}`
      : `⚠️ Não anotei: ${falha}`));
  }
  if (excedentes) {
    saida.push(`⚠️ Máximo de ${MAX_TAREFAS_POR_MSG} por mensagem: ${excedentes} ${excedentes === 1 ? 'linha ficou' : 'linhas ficaram'} de fora. Mande de novo só ${excedentes === 1 ? 'ela' : 'elas'}.`);
  }
  await enviarHtml(chatId, saida.join('\n\n'));
  // Fixada UMA vez, depois de todas.
  if (criadas.length) await atualizarFixadaAvisando(chatId);
}

async function handleListaTarefas(chatId) {
  const { d, erro } = await rpcTarefa('bot_tarefa_lista', {});
  if (erro) { await enviarTextoPuro(chatId, `⚠️ Não consegui ler a lista: ${erro}`); return; }
  const pendentes = Array.isArray(d.pendentes) ? d.pendentes : [];
  // /lista não corta: é o lugar pra ver tudo (a fixada manda pra cá).
  if (!pendentes.length) { await enviarHtml(chatId, SEM_PENDENTES); return; }
  const hoje = hojeISO();
  await enviarHtml(chatId,
    [cabecalhoPendentes(pendentes.length), ...pendentes.map(t => blocoTarefa(t, hoje)), RODAPE_TAREFAS].join('\n\n'));
}

async function handleFeito(chatId, msg, text) {
  const ids = parseNumerosTarefa(text);
  if (!ids.length) { await enviarTextoPuro(chatId, 'Diga o número. Ex: /feito 12 (ou várias: /feito 12 15 18)'); return; }
  const quem = primeiroNome(msg.from);
  const { d, erro } = await rpcTarefa('bot_tarefa_feito', { p_ids: ids, p_quem: quem });
  if (erro) { await enviarTextoPuro(chatId, `⚠️ Não marquei: ${erro}`); return; }

  const concluidas = Array.isArray(d.concluidas) ? d.concluidas : [];
  const faltam = Array.isArray(d.nao_encontradas) ? d.nao_encontradas : [];
  const blocos = concluidas.map(t =>
    `✅ <b>Tarefa ${escHtml(t.id)} concluída</b>\n${escHtml(textoUmaLinha(t.texto))}\n<i>por ${escHtml(quem)}</i>`);
  if (faltam.length) {
    blocos.push(`⚠️ Não encontrei pendente: ${faltam.map(escHtml).join(', ')} (não existe ou já foi concluída)`);
  }
  await enviarHtml(chatId, blocos.join('\n\n') || '⚠️ Nada foi marcado.');
  if (concluidas.length) await atualizarFixadaAvisando(chatId);
}

// /reabrir e /apagar: um número, mesma forma de resposta.
async function handleTarefaUnica(chatId, text, fn, verbo, emoji) {
  const [id] = parseNumerosTarefa(text);
  if (!id) { await enviarTextoPuro(chatId, `Diga o número. Ex: ${text.split(/\s+/)[0].split('@')[0]} 12`); return; }
  const { d, erro } = await rpcTarefa(fn, { p_id: id });
  if (erro) { await enviarTextoPuro(chatId, `⚠️ Tarefa ${id}: ${erro}`); return; }
  await enviarHtml(chatId, `${emoji} <b>Tarefa ${escHtml(d.id ?? id)} ${verbo}</b>\n${escHtml(textoUmaLinha(d.texto))}`);
  await atualizarFixadaAvisando(chatId);
}

// "28/09 14:30" em São Paulo.
function dataHoraCurta(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.day}/${p.month} ${p.hour}:${p.minute}`;
}

async function handleFeitas(chatId) {
  const { d, erro } = await rpcTarefa('bot_tarefas_feitas', { p_limite: 10 });
  if (erro) { await enviarTextoPuro(chatId, `⚠️ Não consegui ler as concluídas: ${erro}`); return; }
  const feitas = Array.isArray(d.feitas) ? d.feitas : [];
  if (!feitas.length) { await enviarTextoPuro(chatId, 'Nenhuma tarefa concluída ainda.'); return; }
  const blocos = feitas.map(t => {
    const meta = [t.feito_por, dataHoraCurta(t.feito_em)].filter(Boolean).join(' · ');
    return `<b>${escHtml(t.id)}.</b> ${escHtml(textoUmaLinha(t.texto))}${meta ? `\n<i>${escHtml(meta)}</i>` : ''}`;
  });
  await enviarHtml(chatId, ['📗 <b>ÚLTIMAS CONCLUÍDAS</b>', ...blocos].join('\n\n'));
}

async function handleComandoTarefa(chatId, cmd, text, msg) {
  if (cmd === '/nova') return handleNovaTarefa(chatId, msg, text);
  if (cmd === '/lista') return handleListaTarefas(chatId);
  if (cmd === '/feito') return handleFeito(chatId, msg, text);
  if (cmd === '/reabrir') return handleTarefaUnica(chatId, text, 'bot_tarefa_reabrir', 'reaberta', '↩️');
  if (cmd === '/apagar') return handleTarefaUnica(chatId, text, 'bot_tarefa_apagar', 'apagada', '🗑️');
  if (cmd === '/feitas') return handleFeitas(chatId);
  if (cmd === '/instrucoes') return enviarTextoPuro(chatId, INSTRUCOES_TAREFAS);
}

// --- Lembrete diário (10h) -------------------------------------------------
//
// Roda de hora em hora das 10h às 23h pelo mesmo motivo do lembrete dos chips
// (serviço dormindo às 10h não pode perder o dia). Quem garante que sai UMA
// vez por dia é o banco: bot_tarefas_lembrete só devolve enviar=true na
// primeira chamada do dia.

async function enviarLembreteTarefas() {
  const grupo = await chatAtualizacoes();
  if (!grupo) return false; // sem grupo não gasta o "enviar" do dia

  const l = await callRpc('bot_tarefas_lembrete', { p_token: BOT_SYNC_TOKEN });
  if (!l || l.ok === false || !l.enviar) return false;

  const d = await callRpc('bot_tarefa_lista', { p_token: BOT_SYNC_TOKEN });
  const pendentes = (d && Array.isArray(d.pendentes)) ? d.pendentes : [];
  if (pendentes.length) {
    const n = pendentes.length;
    const hoje = hojeISO();
    await enviarHtml(grupo, montarComCorte(
      `☀️ <b>Bom dia!</b> Tem ${n} ${n === 1 ? 'atualização esperando' : 'atualizações esperando'}:`,
      pendentes.map(t => blocoTarefa(t, hoje)),
      RODAPE_TAREFAS,
    ));
  }
  // Uma vez por dia a fixada é reescrita mesmo sem mudança: é o que mantém o
  // "há N dias" em dia.
  await atualizarFixada();
  return true;
}

// ---------------------------------------------------------------------------
// /poddomes — 1 pod por mês, de graça, para cada vendedor
//
// Só uma saída de estoque: não passa por `sales`, então não entra em
// faturamento, comissão nem meta. Quem decide tudo é o banco, na mesma
// transação da baixa (db/pod-do-mes.sql): dono, limite do mês e se é pod. Aqui
// fica só o que é da mensagem: a quantidade digitada e os textos.
// ---------------------------------------------------------------------------

const NOMES_MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho',
  'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const nomeMes = iso => NOMES_MESES[parseInt(String(iso).slice(5, 7), 10) - 1] || '';
const diaMesBR = iso => `${String(iso).slice(8, 10)}/${String(iso).slice(5, 7)}`;

const AVISO_POD_UMA_UNIDADE = '🎁 O pod do mês é sempre 1 unidade. Mande só um produto, sem quantidade: `/poddomes Ignite V55 Grape Ice`';
const AVISO_POD_SO_VENDEDOR = '⛔ O pod do mês é só para vendedor cadastrado. Se você é vendedor, mande /sou SeuNome uma vez.';

// { produto } ou { invalida: true }. Quantidade na frente ("2 ignite", "2x
// ignite", "-1 ignite") ou no fim ("ignite x2"); só 1 passa. Só até 2 dígitos,
// para não confundir com um número que faça parte do nome do produto.
function parsePodDoMes(texto) {
  const linhas = String(texto || '').replace(/^\/poddomes(@\S+)?/i, '').split('\n')
    .map(l => l.trim()).filter(Boolean);
  if (linhas.length > 1) return { invalida: true };
  let produto = linhas[0] || '';
  const frente = produto.match(/^[-+]?\s*(\d{1,2})\s*x?\s+(\S.*)$/i);
  if (frente) {
    if (parseInt(frente[1], 10) !== 1) return { invalida: true };
    produto = frente[2].trim();
  }
  const fim = produto.match(/\s(?:x\s*(\d{1,2})|(\d{1,2})\s*x)$/i);
  if (fim) {
    if (parseInt(fim[1] || fim[2], 10) !== 1) return { invalida: true };
    produto = produto.slice(0, fim.index).trim();
  }
  return { produto };
}

function textoPodJaUsado(d) {
  return `Você já pegou seu pod do mês de ${nomeMes(d.mes)}: ${escapeMd(String(d.produto))}, no dia ${diaMesBR(d.dia)}. O próximo libera dia ${diaMesBR(d.proximo)}.`;
}

// Nunca lança: sem a lista, a mensagem de comissão sai igual, só sem a linha 🎁.
async function dadosPodDoMes(ref) {
  try {
    const body = { p_token: BOT_SYNC_TOKEN };
    if (ref) body.p_ref = ref;
    const d = await callRpc('bot_pod_do_mes_lista', body);
    return d && Array.isArray(d.itens) ? d.itens : [];
  } catch (err) {
    console.error('bot_pod_do_mes_lista:', err.message);
    return [];
  }
}

function linhasPods(pods) {
  return (pods || []).map(p =>
    `🎁 Pod do mês: ${escapeMd(String(p.vendedor ?? '?'))} (${escapeMd(String(p.produto ?? ''))})`);
}

function blocoPods(pods) {
  const linhas = linhasPods(pods);
  return linhas.length ? ['', ...linhas] : [];
}

async function handlePodDoMes(chatId, text, from) {
  const { produto, invalida } = parsePodDoMes(text);
  if (invalida) { await sendTelegram(chatId, AVISO_POD_UMA_UNIDADE); return; }

  let d = null;
  try {
    d = produto
      ? await callRpc('bot_pod_do_mes', { p_token: BOT_SYNC_TOKEN, p_produto: produto, p_meta: metaUsuario(from) })
      : await callRpc('bot_pod_do_mes_status', { p_token: BOT_SYNC_TOKEN, p_meta: metaUsuario(from) });
  } catch (err) {
    console.error('bot_pod_do_mes:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC do pod do mês não existe no banco — falta rodar o SQL (db/pod-do-mes.sql).'
      : '⚠️ Erro ao registrar o pod do mês. Nada foi tirado do estoque.');
    return;
  }
  const status = d && d.status;

  if (status === 'nao_vendedor') { await sendTelegram(chatId, AVISO_POD_SO_VENDEDOR); return; }
  if (status === 'ja_usou' || status === 'usado') { await sendTelegram(chatId, textoPodJaUsado(d)); return; }
  if (status === 'disponivel') {
    await sendTelegram(chatId, `Seu pod do mês de ${nomeMes(d.mes)} ainda está disponível 🎁`);
    return;
  }
  if (status === 'nao_pod') {
    await sendTelegram(chatId, `🎁 O pod do mês é só para pod. ${escapeMd(`${d.model} ${d.flavor}`)} não é pod. Nada foi tirado do estoque.`);
    return;
  }
  if (status === 'ok') {
    const texto = `🎁 Pod do mês do ${escapeMd(String(d.vendedor))} registrado: ${escapeMd(String(d.produto))}. Saiu 1 do estoque, sem comissão. Próximo só em ${nomeMes(d.proximo)}.`;
    await sendTelegram(chatId, texto);
    // O pod já saiu: uma falha neste aviso não pode virar "erro ao registrar".
    try { await enviarFaturamento(texto); }
    catch (err) { console.error('aviso do pod do mês no faturamento:', err.message); }
    return;
  }
  // Não encontrado, ambíguo e sem estoque: as mesmas mensagens da baixa.
  await sendTelegram(chatId, `❌ ${escapeMd(mapResultado(d, 'baixa').msg)}`);
}

async function handlePodDoMesDesfazer(chatId, text, from) {
  const nome = String(text || '').replace(/^\/poddomes_desfazer(@\S+)?/i, '').trim();
  if (!nome) { await sendTelegram(chatId, 'Uso: `/poddomes_desfazer Rodrigo`'); return; }

  let d = null;
  try {
    d = await callRpc('bot_pod_do_mes_desfazer', { p_token: BOT_SYNC_TOKEN, p_vendedor: nome, p_meta: metaUsuario(from) });
  } catch (err) {
    console.error('bot_pod_do_mes_desfazer:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC do pod do mês não existe no banco — falta rodar o SQL (db/pod-do-mes.sql).'
      : '⚠️ Erro ao desfazer o pod do mês. O estoque não foi alterado.');
    return;
  }
  const status = d && d.status;
  if (status === 'nao_socio') { await sendTelegram(chatId, SO_SOCIOS); return; }
  if (status === 'vendedor_nao_encontrado') {
    const nomes = Array.isArray(d.nomes) ? d.nomes : [];
    await sendTelegram(chatId, [`⚠️ Não achei o vendedor "${escapeMd(nome)}".`, ...(nomes.length
      ? ['', 'Nomes possíveis:', ...nomes.map(n => `• ${escapeMd(String(n))}`)] : [])].join('\n'));
    return;
  }
  if (status === 'nao_usou') {
    await sendTelegram(chatId, `${escapeMd(String(d.vendedor))} não tem pod do mês de ${nomeMes(d.mes)} para desfazer.`);
    return;
  }
  if (status === 'ok') {
    await sendTelegram(chatId, `↩️ Pod do mês do ${escapeMd(String(d.vendedor))} desfeito: ${escapeMd(String(d.produto))}. Voltou 1 ao estoque e o pod de ${nomeMes(d.mes)} está liberado de novo.`);
    return;
  }
  await sendTelegram(chatId, '⚠️ Erro ao desfazer o pod do mês.');
}

// ---------------------------------------------------------------------------
// /consignado — tira do estoque SEM virar venda
//
// Produto que sai em consignação (fica com alguém, volta ou é acertado depois)
// não pode entrar no faturamento, no caixa nem na comissão do Rod. Quem garante
// isso é a RPC bot_consignado, que tem o mesmo contrato da
// bot_movimentar_estoque (itens com qty POSITIVA; resposta com `resultados`,
// direction = 'consignado'). As mensagens de erro são as mesmas da baixa.
//
//   /consignado 2 Ignite V50 Grape
//   /consignado pra João        <- opcional; também "para" e "p/"
//   2 Ignite V50 Grape
//   1 Elfbar 40000 Ice King Miami Mint
// ---------------------------------------------------------------------------

const RE_CONSIGNADO_PESSOA = /^(?:pra|para|p\/)\s+(\S.*)$/i;
// "2 Ignite V50 Grape" ou "2x Ignite..." — sinal na frente é tolerado ("-2"),
// é o hábito de quem lança baixa o dia todo.
const RE_CONSIGNADO_ITEM = /^[-+]?\s*(\d+)\s*x?\s+(\S.*)$/i;

const USO_CONSIGNADO =
  'Uso: `/consignado 2 Ignite V50 Grape`\nVários itens: um por linha embaixo do `/consignado`.\nPra quem foi (opcional): `/consignado pra João` na primeira linha.';

// { pessoa, itens: [{ produto, qty }], invalidas: [linha] }
function parseConsignado(texto) {
  const linhas = String(texto || '').split('\n');
  const primeira = linhas[0].replace(/^\/consignado(@\S+)?/i, '').trim();
  const resto = linhas.slice(1).map(l => l.trim()).filter(Boolean);

  let pessoa = null;
  const candidatas = [];
  const mPessoa = primeira.match(RE_CONSIGNADO_PESSOA);
  if (mPessoa) pessoa = mPessoa[1].trim();
  else if (primeira) candidatas.push(primeira);
  candidatas.push(...resto);

  const itens = [];
  const invalidas = [];
  for (const l of candidatas) {
    const m = l.match(RE_CONSIGNADO_ITEM);
    const qty = m ? parseInt(m[1], 10) : 0;
    if (m && qty > 0) itens.push({ produto: m[2].trim(), qty });
    else invalidas.push(l);
  }
  return { pessoa, itens, invalidas };
}

async function handleConsignado(chatId, text) {
  const { pessoa, itens, invalidas } = parseConsignado(text);
  if (!itens.length) {
    const ruins = invalidas.length ? `Não entendi: ${invalidas.map(l => `\`${escapeMd(l)}\``).join(', ')}\n\n` : '';
    await sendTelegram(chatId, `${ruins}${USO_CONSIGNADO}`);
    return;
  }

  let data = null;
  try {
    data = await callRpc('bot_consignado', { p_token: BOT_SYNC_TOKEN, p_items: itens, p_pessoa: pessoa });
  } catch (err) {
    console.error('bot_consignado:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_consignado` não existe no banco — falta rodar o SQL do consignado.'
      : '⚠️ Erro ao registrar o consignado. Nada foi tirado do estoque.');
    return;
  }

  const resultados = (data && data.resultados) || [];
  const linhas = [`📦 *Consignado*${pessoa ? ` (pra ${escapeMd(pessoa)})` : ''}`];
  let saiu = 0;
  itens.forEach((it, i) => {
    const r = resultados[i];
    if (r && r.status === 'ok') {
      saiu++;
      const nome = [r.model, r.flavor].filter(Boolean).join(' – ') || it.produto;
      const antes = r.stock_before != null ? r.stock_before : Number(r.stock_after) + Number(r.qty);
      linhas.push(`• ${r.qty}x ${escapeMd(nome)} (estoque ${antes} → ${r.stock_after})`);
    } else {
      const m = mapResultado(r || { status: 'erro', input: it.produto }, 'baixa');
      linhas.push(`❌ ${escapeMd(m.msg)}`);
    }
  });
  for (const l of invalidas) linhas.push(`❌ Formato inválido: \`${escapeMd(l)}\` — use \`2 Ignite V50 Grape\``);
  linhas.push(saiu ? '_Não conta como venda nem comissão._' : '_Nada foi tirado do estoque._');
  await sendTelegram(chatId, linhas.join('\n'));
}

// ---------------------------------------------------------------------------
// /troca — o cliente devolveu um pod e levou outro: tira do estoque, NÃO é
// venda e NÃO conta comissão. Guarda o motivo (defeito ou outro) para o
// sistema mostrar a taxa de defeito por modelo e sabor (tela Estoque > Trocas).
//
//   /troca defeito
//   1 Ignite V50 Grape
//
//   /troca 1 Ignite V50 Grape defeito
//   /troca outro: cliente não gostou do sabor
//   1 Ignite V50 Grape
//
//   /troca ENTREGA ERRADA MOTOBOY      (motivo livre: vira "outro" com o texto)
//   -1 Elfbar 10000 Touch Miami Mint
//
// Sem motivo, o bot pergunta: responder a mensagem dele com "defeito" ou
// "outro ..." grava o motivo. O jeito antigo continua: /consignado com a
// palavra "troca" vira troca (vai para a mesma RPC, origem 'consignado').
// ---------------------------------------------------------------------------

const USO_TROCA =
  'Uso: `/troca defeito` e os itens embaixo, um por linha (`1 Ignite V50 Grape`).\nOutro motivo: `/troca outro: cliente não gostou` e os itens embaixo.';

// { motivo: 'defeito'|'outro'|null, detalhe, itens: [{ produto, qty }], invalidas: [linha] }
function parseTroca(texto) {
  const linhas = String(texto || '').split('\n');
  let primeira = linhas[0].replace(/^\/(troca|consignado)(@\S+)?/i, '').trim();
  const resto = linhas.slice(1).map(l => l.trim()).filter(Boolean);
  let motivo = null;
  let detalhe = null;

  // "outro" só vale na primeira linha (tudo depois dele é o detalhe)
  const mOutro = primeira.match(/(?:^|\s)(?:motivo\s*:?\s*)?outro(?:\s+motivo)?\s*[:\-–]?\s*(.*)$/i);
  if (mOutro) {
    motivo = 'outro';
    detalhe = mOutro[1].trim() || null;
    primeira = primeira.slice(0, mOutro.index).trim();
  }
  const limpar = (l) => {
    let t = l.replace(/\btrocas?\b/gi, ' ');
    if (/\b(com\s+)?defeito\b/i.test(t)) {
      if (!motivo) motivo = 'defeito';
      t = t.replace(/\b(motivo\s*:?\s*)?(com\s+)?defeito\b/gi, ' ');
    }
    return t.replace(/\s+/g, ' ').replace(/^[\s:\-–]+|[\s:\-–]+$/g, '').trim();
  };

  const candidatas = [];
  const p = limpar(primeira);
  const mPessoa = p.match(RE_CONSIGNADO_PESSOA);
  if (mPessoa) detalhe = [detalhe, `para ${mPessoa[1].trim()}`].filter(Boolean).join(' · ');
  else if (p) {
    // Primeira linha sem quantidade na frente é o MOTIVO, com quantas palavras
    // for ("/troca ENTREGA ERRADA MOTOBOY"), e não um produto.
    const mi = p.match(RE_CONSIGNADO_ITEM);
    if (mi && parseInt(mi[1], 10) > 0) candidatas.push(p);
    else {
      detalhe = [detalhe, p].filter(Boolean).join(' · ');
      if (!motivo) motivo = 'outro';
    }
  }
  for (const l of resto) { const t = limpar(l); if (t) candidatas.push(t); }

  const itens = [];
  const invalidas = [];
  for (const l of candidatas) {
    const m = l.match(RE_CONSIGNADO_ITEM);
    const qty = m ? parseInt(m[1], 10) : 0;
    if (m && qty > 0) itens.push({ produto: m[2].trim(), qty });
    else invalidas.push(l);
  }
  return { motivo, detalhe, itens, invalidas };
}

// pergunta do motivo -> ids das trocas (chave: chat:mensagem do bot). Some ao reiniciar
// o servidor; aí a troca fica "sem motivo" no sistema.
const trocasSemMotivo = new Map();

async function handleTroca(chatId, text, msg, origem = 'troca') {
  const { motivo, detalhe, itens, invalidas } = parseTroca(text);
  if (!itens.length) {
    const ruins = invalidas.length ? `Não entendi: ${invalidas.map(l => `\`${escapeMd(l)}\``).join(', ')}\n\n` : '';
    await sendTelegram(chatId, `${ruins}${USO_TROCA}`);
    return;
  }

  let data = null;
  try {
    data = await callRpc('bot_troca', {
      p_token: BOT_SYNC_TOKEN, p_items: itens, p_motivo: motivo, p_detalhe: detalhe,
      p_meta: { chat_id: chatId, message_id: msg && msg.message_id, ...metaUsuario(msg && msg.from) },
      p_origem: origem,
    });
  } catch (err) {
    console.error('bot_troca:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_troca` não existe no banco — falta rodar o SQL das trocas.'
      : '⚠️ Erro ao registrar a troca. Nada foi tirado do estoque.');
    return;
  }

  const resultados = (data && data.resultados) || [];
  const rotulo = motivo === 'defeito' ? ' (defeito)' : motivo === 'outro' ? ` (outro motivo${detalhe ? `: ${escapeMd(detalhe)}` : ''})` : '';
  const linhas = [`↩️ *Troca*${rotulo}`];
  let saiu = 0;
  itens.forEach((it, i) => {
    const r = resultados[i];
    if (r && r.status === 'ok') {
      saiu++;
      const nome = [r.model, r.flavor].filter(Boolean).join(' – ') || it.produto;
      const antes = r.stock_before != null ? r.stock_before : Number(r.stock_after) + Number(r.qty);
      linhas.push(`• ${r.qty}x ${escapeMd(nome)} (estoque ${antes} → ${r.stock_after})`);
    } else {
      const m = mapResultado(r || { status: 'erro', input: it.produto }, 'baixa');
      linhas.push(`❌ ${escapeMd(m.msg)}`);
    }
  });
  for (const l of invalidas) linhas.push(`❌ Formato inválido: \`${escapeMd(l)}\` — use \`1 Ignite V50 Grape\``);
  linhas.push(saiu ? '_Não conta como venda nem comissão._' : '_Nada foi tirado do estoque._');

  const ids = (data && data.ids) || [];
  if (!saiu || motivo || !ids.length) {
    await sendTelegram(chatId, linhas.join('\n'));
    return;
  }
  linhas.push('', '❓ *Qual foi o motivo?* Responda ESTA mensagem com *defeito* ou *outro* (pode contar o que houve).');
  const env = await telegramApi('sendMessage', { chat_id: chatId, text: linhas.join('\n'), parse_mode: 'Markdown' });
  const idMsg = env && env.ok && env.result && env.result.message_id;
  if (!idMsg) { await sendTelegram(chatId, linhas.join('\n')); return; }
  trocasSemMotivo.set(`${chatId}:${idMsg}`, ids);
  if (trocasSemMotivo.size > 200) trocasSemMotivo.delete(trocasSemMotivo.keys().next().value);
}

// resposta à pergunta do motivo
async function handleMotivoTroca(chatId, text, ids, chave) {
  const t = String(text || '').trim();
  const motivo = /\bdefeito\b/i.test(t) ? 'defeito' : 'outro';
  const detalhe = motivo === 'outro' ? (t.replace(/^\s*outro(\s+motivo)?\s*[:\-–]?\s*/i, '').trim() || null) : null;
  try {
    await callRpc('bot_troca_motivo', { p_token: BOT_SYNC_TOKEN, p_ids: ids, p_motivo: motivo, p_detalhe: detalhe });
  } catch (err) {
    console.error('bot_troca_motivo:', err.message);
    await sendTelegram(chatId, '⚠️ Não consegui salvar o motivo. Responda de novo daqui a pouco.');
    return;
  }
  trocasSemMotivo.delete(chave);
  await sendTelegram(chatId, `✅ Motivo da troca salvo: *${motivo === 'defeito' ? 'defeito' : 'outro'}*${detalhe ? ` (${escapeMd(detalhe)})` : ''}.`);
}

// ---------------------------------------------------------------------------
// /correção — desfazer uma venda lançada errado (grupo de vendas)
//
// "/correção" sozinho lista as vendas dos últimos 7 dias de quem mandou (sócio
// vê as de todos), numeradas. "/correção N" desfaz a venda N inteira: os itens
// voltam pro estoque e a venda sai da comissão e do resumo do dia. Pra trocar
// o sabor, desfaz e lança de novo. Sempre pelo id que veio da lista (igual ao
// /caixa apagar): nunca "a última", que muda de alvo entre ler e digitar.
// ---------------------------------------------------------------------------
const CORRECAO_LISTA_MS = 30 * 60 * 1000;
const correcaoListada = new Map(); // `${chatId}:${userId}` -> { at, vendas: [{ sale_id, hora, itens }] }

// /stories: o vendedor manda o PRINT do stories (foto) com /stories na legenda.
// Fica pendente até um sócio aprovar no sistema (tela Bônus da equipe); aprovado,
// soma o valor do stories no ganho do mês dele. No grupo de vendas não aparece valor.
async function handleStories(chatId, msg) {
  const arq = arquivoComprovante(msg);
  if (!arq || !String(arq.mime).startsWith('image/')) {
    await sendTelegram(chatId, '📸 Mande o print do stories como *foto*, com /stories na legenda.');
    return;
  }
  if (arq.size > 2_000_000) {
    await sendTelegram(chatId, '📸 Esse print ficou grande demais. Mande como foto normal (não como arquivo).');
    return;
  }
  let imagem;
  try {
    const buf = await baixarArquivoTelegram(arq.fileId);
    imagem = `data:${arq.mime};base64,${buf.toString('base64')}`;
  } catch (e) {
    console.error('stories: download', e.message);
    await sendTelegram(chatId, '⚠️ Não consegui baixar o print. Mande de novo.');
    return;
  }
  const legenda = String(msg.caption || '').replace(/^\/stories\S*\s*/i, '').trim();
  let r;
  try {
    r = await callRpc('bot_stories_registrar', {
      p_token: BOT_SYNC_TOKEN,
      p_imagem: imagem,
      p_meta: { chat_id: chatId, message_id: msg.message_id, legenda: legenda || undefined, ...metaUsuario(msg.from) },
    });
  } catch (e) {
    console.error('stories: rpc', e.message);
    await sendTelegram(chatId, '⚠️ Não consegui registrar o stories agora. Tente de novo em instantes.');
    return;
  }
  if (!r || r.ok === false) {
    await sendTelegram(chatId, `⚠️ ${(r && r.erro) || 'Não consegui registrar o stories.'}`);
    return;
  }
  await sendTelegram(chatId,
    `📸 Stories recebido, ${r.vendedor}! Fica pendente até um sócio aprovar no sistema.` +
    ' Aprovado, entra no seu ganho do mês.');
}

function ehComandoCorrecao(cmd) {
  const c = String(cmd || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
  return c === '/correcao' || c === '/corrigir';
}

function tirarDoResumoDoDia(modelos) {
  for (const m of modelos || []) {
    const k = m.modelo || '(sem modelo)';
    if (vendasDoDia[k] == null) continue;
    vendasDoDia[k] = Math.max(0, vendasDoDia[k] - (Number(m.qtd) || 0));
    if (!vendasDoDia[k]) delete vendasDoDia[k];
  }
}

// 10/12/2026: a lista passou de "só hoje" para os últimos 7 dias (contando
// hoje, dia do calendário em Brasília), separada por dia, do mais recente para
// o mais antigo, com hora, produto e valor. Se cabe numa mensagem, vai tudo;
// se não, vai o dia de hoje e um botão para cada um dos outros dias. Nenhuma
// venda fica de fora: os números valem para a lista inteira.
const CORRECAO_DIAS = 7;
const CORRECAO_CABE = 3500;
const DIAS_SEMANA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

function partesDoDia(dia) {
  const [a, m, d] = String(dia || '').split('-').map(Number);
  const dt = new Date(Date.UTC(a, (m || 1) - 1, d || 1));
  return { dm: `${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`, sem: DIAS_SEMANA[dt.getUTCDay()], dt };
}
function rotuloDiaCorrecao(dia, hoje) {
  const { dm, sem, dt } = partesDoDia(dia);
  if (dia === hoje) return `Hoje, ${dm} (${sem})`;
  const h = partesDoDia(hoje).dt;
  if (hoje && h - dt === 24 * 3600 * 1000) return `Ontem, ${dm} (${sem})`;
  return `${dm} (${sem})`;
}
function linhaVendaCorrecao(v, n, socio) {
  if (v.desfeita) return `*${n}.* ${escapeMd(String(v.hora || ''))} — _desfeita_`;
  const quem = socio && v.vendedor ? ` · ${escapeMd(v.vendedor)}` : '';
  const valor = v.valor != null && v.valor !== '' ? ` — R$ ${fmtBR(Number(v.valor) || 0)}` : '';
  const marcas = `${v.atacado ? ' _(atacado)_' : ''}${v.meia ? ' 🤝' : ''}${v.fechada ? ' 🔒' : ''}`;
  return `*${n}.* ${escapeMd(String(v.hora || ''))} — ${escapeMd(String(v.itens || ''))}${valor}${quem}${marcas}`;
}
// Dias da lista, do mais recente para o mais antigo, cada um com as suas
// linhas já numeradas (o número é a posição na lista inteira).
function diasDaCorrecao(lista) {
  const dias = [];
  lista.vendas.forEach((v, i) => {
    const dia = String(v.dia || lista.hoje || '');
    let d = dias[dias.length - 1];
    if (!d || d.dia !== dia) { d = { dia, linhas: [], vivas: 0 }; dias.push(d); }
    d.linhas.push(linhaVendaCorrecao(v, i + 1, lista.socio));
    if (!v.desfeita) d.vivas++;
  });
  return dias;
}
const RODAPE_CORRECAO = [
  'Pra desfazer uma venda lançada errado: `/correção N` (ex.: `/correção 1`).',
  '_Os itens voltam pro estoque e saem da comissão. Depois é só lançar certo de novo._',
];

async function handleCorrecao(chatId, text, from) {
  const meta = metaUsuario(from);
  const chave = `${chatId}:${meta.user_id}`;
  const arg = (String(text || '').trim().split(/\s+/)[1] || '').trim();

  if (!arg) {
    let d;
    try {
      d = await callRpc('bot_correcao_lista_dias', { p_token: BOT_SYNC_TOKEN, p_meta: meta, p_dias: CORRECAO_DIAS });
    } catch (err) {
      console.error('bot_correcao_lista_dias:', err.message);
      await sendTelegram(chatId, rpcAusente(err.message)
        ? '⚠️ A RPC `bot_correcao_lista_dias` não existe no banco — falta rodar o db/meia-junto-correcao-7dias.sql.'
        : '⚠️ Não consegui buscar as vendas. Tente de novo.');
      return;
    }
    if (!d || d.ok === false) { await sendTelegram(chatId, `⚠️ ${escapeMd((d && d.erro) || 'Não consegui buscar as vendas.')}`); return; }
    const vendas = Array.isArray(d.vendas) ? d.vendas : [];
    if (!vendas.length) {
      await sendTelegram(chatId, d.socio ? `Nenhuma venda do bot nos últimos ${CORRECAO_DIAS} dias.` : `Você não tem venda lançada nos últimos ${CORRECAO_DIAS} dias.`);
      return;
    }
    const hoje = String(d.hoje || vendas[0].dia || '');
    const lista = { at: Date.now(), vendas, socio: !!d.socio, hoje };
    correcaoListada.set(chave, lista);
    const dias = diasDaCorrecao(lista);
    const titulo = `🛠️ *${d.socio ? 'Vendas' : 'Suas vendas'} dos últimos ${CORRECAO_DIAS} dias* (${vendas.length})`;
    const temFechada = vendas.some(v => v.fechada);
    const legenda = temFechada ? ['🔒 _mês de comissão já fechado: não dá pra desfazer pelo bot_'] : [];

    const tudo = [titulo];
    for (const dia of dias) tudo.push('', `📅 *${rotuloDiaCorrecao(dia.dia, hoje)}*`, ...dia.linhas);
    tudo.push('', ...legenda, ...RODAPE_CORRECAO);
    if (tudo.join('\n').length <= CORRECAO_CABE) {
      await sendTelegram(chatId, tudo.join('\n'));
      return;
    }

    // Lista grande: hoje inteiro (em quantas mensagens precisar) e um botão
    // por dia para os outros dias.
    const deHoje = dias.find(x => x.dia === hoje);
    const cabeca = [titulo, '', `📅 *${rotuloDiaCorrecao(hoje, hoje)}*`, ...(deHoje ? deHoje.linhas : ['_Nenhuma venda hoje._'])];
    await sendTelegram(chatId, cabeca.join('\n'));
    const outros = dias.filter(x => x.dia !== hoje);
    const botoes = [];
    for (const x of outros) {
      const { dm, sem } = partesDoDia(x.dia);
      const b = { text: `${dm} ${sem} · ${x.linhas.length} ${x.linhas.length === 1 ? 'venda' : 'vendas'}`, callback_data: `cx:${x.dia}` };
      const ultima = botoes[botoes.length - 1];
      if (ultima && ultima.length < 2) ultima.push(b); else botoes.push([b]);
    }
    const pe = [...(outros.length ? ['👇 *Outros dias:* toque no dia para ver as vendas dele.', ''] : []), ...legenda, ...RODAPE_CORRECAO];
    if (outros.length) await enviarComBotoes(chatId, pe.join('\n'), botoes);
    else await sendTelegram(chatId, pe.join('\n'));
    return;
  }

  const n = /^\d+$/.test(arg) ? Number(arg) : NaN;
  if (!n) {
    await sendTelegram(chatId, `Uso: \`/correção\` pra ver suas vendas dos últimos ${CORRECAO_DIAS} dias, e \`/correção N\` pra desfazer a venda N.`);
    return;
  }
  const lista = correcaoListada.get(chave);
  if (!lista || Date.now() - lista.at > CORRECAO_LISTA_MS) {
    await sendTelegram(chatId, '⏳ Mande `/correção` primeiro pra ver a lista (ela vale 30 min).');
    return;
  }
  const venda = lista.vendas[n - 1];
  if (!venda) {
    await sendTelegram(chatId, `❌ Não existe o número ${n} na lista. Mande \`/correção\` pra ver de novo.`);
    return;
  }
  if (venda.desfeita) {
    await sendTelegram(chatId, `ℹ️ A venda ${n} já foi desfeita.`);
    return;
  }
  let r;
  try {
    r = await callRpc('bot_correcao_desfazer_dias', { p_token: BOT_SYNC_TOKEN, p_sale_id: venda.sale_id, p_meta: meta, p_dias: CORRECAO_DIAS });
  } catch (err) {
    console.error('bot_correcao_desfazer_dias:', err.message);
    await sendTelegram(chatId, '⚠️ Não consegui desfazer. Nada foi mudado; tente de novo.');
    return;
  }
  if (!r || r.ok === false) { await sendTelegram(chatId, `⚠️ ${escapeMd((r && r.erro) || 'Não consegui desfazer.')}`); return; }
  // O contador reserva do resumo é só do dia de hoje: venda de outro dia não sai dele.
  if (r.do_dia !== false) tirarDoResumoDoDia(r.modelos);
  lista.vendas[n - 1] = { ...venda, desfeita: true, sale_id: null };
  const dia = r.dia || (venda.dia ? partesDoDia(venda.dia).dm : '');
  await sendTelegram(chatId,
    `↩️ *Venda ${dia ? `de ${escapeMd(String(dia))} ` : ''}às ${escapeMd(String(r.hora || venda.hora || ''))} desfeita*\n${escapeMd(String(r.itens || venda.itens || ''))}\n` +
    `_${Number(r.unidades) === 1 ? '1 item voltou' : `${Number(r.unidades) || 'Os'} itens voltaram`} pro estoque e saíram da comissão._`);
}

// Botão de um dia da lista do /correção ("cx:AAAA-MM-DD"): manda as vendas
// daquele dia, com os mesmos números da lista de quem pediu.
async function handleCallbackCorrecao(cq) {
  const msg = cq.message || {};
  const chatId = msg.chat && msg.chat.id;
  const responder = (texto, alerta = false) => telegramApi('answerCallbackQuery', { callback_query_id: cq.id, text: texto, show_alert: alerta });
  const m = String(cq.data || '').match(/^cx:(\d{4}-\d{2}-\d{2})$/);
  if (!m || chatId == null) { await responder(''); return; }
  const lista = correcaoListada.get(`${chatId}:${cq.from && cq.from.id}`);
  if (!lista || Date.now() - lista.at > CORRECAO_LISTA_MS) {
    await responder('Essa lista venceu ou é de outra pessoa. Mande /correção para abrir a sua.', true);
    return;
  }
  const dia = diasDaCorrecao(lista).find(x => x.dia === m[1]);
  if (!dia) { await responder('Sem vendas nesse dia.', true); return; }
  await responder('');
  await sendTelegram(chatId, [`📅 *${rotuloDiaCorrecao(dia.dia, lista.hoje)}*`, ...dia.linhas, '', '_Pra desfazer:_ `/correção N`'].join('\n'));
}

const AJUDA = '👋 *Bot de Estoque – 015 Pods*\n\n📦 */estoque* — Pods por modelo (acompanhamentos separados)\n🔎 */estoque detalhado* — Com os sabores de cada modelo\n🔴 */zerados* — Sem estoque\n🟡 */baixo* — Estoque = 1\n📊 */relatorio* — Resumo\n📅 */semana* — Relatório da semana (auto: domingo 14h)\n♻️ */reposicao* — Reposição (30 min)\n💰 */comissao* — Sua comissão do mês\n🙋 */sou Nome* — Liga seu Telegram ao vendedor (uma vez só)\n🆔 */meuid* — Seu ID do Telegram\n🛵 */despesas* — Entregas/despesas do Rod no ciclo\n💵 */dinheiro* — Dinheiro em mãos no ciclo\n🏷️ *+DESCONTO 20 motivo* — Desconto combinado na sua última venda\n✂️ */anular N* — Desconta N da sua comissão (`/anular 2 Gabriel`: sócio lança no nome de outro)\n➕ */adicionar N* — Soma N na comissão (só o dono; aceita nome no fim)\n↩️ */desanular N* — Desfaz um /anular (só o dono)\n\n➖ *Baixa (grupo de vendas):* `-1 Ignite 5500 Grape Ice`\n🏷️ *Atacado:* `-6 Elfbar 30000 Cherry atacado`, ou `/atacado` numa linha com o pedido colado embaixo\n↩️ *Desfazer atacado:* `/desatacado` (quem marcou, o dono ou o Rodrigo)\n🛠️ */correção* — lista suas vendas de hoje; `/correção N` desfaz a venda N (volta pro estoque e sai da comissão)\n↩️ */troca defeito* + itens embaixo — troca de cliente: tira do estoque, não é venda nem comissão (motivo: `defeito` ou `outro: ...`)\n📦 */consignado* `2 Ignite V50 Grape` — tira do estoque sem virar venda (vendas ou reposição; `/consignado pra João` + itens embaixo)\n📸 */stories* — mande o print do stories como foto, com /stories na legenda (vale bônus quando um sócio aprovar)\n🎁 */poddomes* `Ignite V55 Grape Ice` — seu pod grátis do mês (1 por mês, sem comissão). Sem produto: mostra se já usou\n↩️ */poddomes\\_desfazer* `Rodrigo` — desfaz o pod do mês (só sócios)\n📸 *Comprovante:* mande a foto/PDF no grupo de vendas — a leitura vai pro grupo de faturamento\n➕ *Entrada (grupo de reposição):* `+1 Ignite 5500 Grape Ice`\n🚚 */levar* `Ignite V400 Ice Menthol 3` — tira do Estoque 2 e põe na loja (reposição ou estoque atualizado)\n🛵 *Despesa do Rod:* `+25 ENTREGA` (ou `+18 UBER centro`)\n💵 *Dinheiro recebido:* `+100 DINHEIRO`\n↩️ *Estorno (lançou errado):* mesmo formato no negativo — `-25 ENTREGA`, `-50 DINHEIRO`\n\n📋 *Pedidos (grupo de pedidos):*\n`/fornecedor` — importar a lista do fornecedor\n`/apelido TE 30K = Elfbar 30000` — casar nome do fornecedor com o do sistema\n`/pedido` · `/pedido detalhe` — 3 partes: buscar no Estoque 2, pedido ao fornecedor (com botões) e ninguém tem\n`/traduzir` + a lista do fornecedor — devolve no formato da reposição (não dá entrada)\n\n💰 *Faturamento (grupo de faturamento):*\n`/faturamento` — resumo do mês (auto: 3h, o dia que fechou)\n`/faturamento 09/2026` — de um mês específico\n`/caixa` · `/caixa 15/09` — o que entrou de dinheiro no dia\n`/caixa corrigir` — lista numerada pra `/caixa apagar N` ou `/caixa valor N 235`\n`/geral` · `/fechamento` — painel e parcial do ciclo (só sócios)\n`/relatorio mes` — dia a dia do mês';

// Qual grupo é este chat, para o /comandos. null = chat que o bot não atende.
async function grupoDoChat(chat) {
  const k = String(chat.id);
  if (k === VENDAS_CHAT_ID) return 'vendas';
  if ((await estadoEstoque()).estoques.some(e => e.chat_id && String(e.chat_id) === k)) return 'vendas';
  if (k === REPOSICAO_CHAT_ID) return 'reposicao';
  const [ped, fat, trad, atu, e2] = await Promise.all([chatPedidos(), chatFaturamento(), chatTraducao(), chatAtualizacoes(), lerConfig(CONFIG_GRUPO_ESTOQUE2)]);
  if (ped && k === String(ped)) return 'pedidos';
  if (fat && k === String(fat)) return 'faturamento';
  if (trad && k === String(trad)) return 'traducao';
  if (atu && k === String(atu)) return 'atualizacoes';
  if ((e2 && k === String(e2).trim()) || (chat.type !== 'private' && tituloEhEstoque2(chat.title))) return 'estoque2';
  return null;
}

async function handleComandos(chatId, text, msg) {
  const grupo = await grupoDoChat(msg.chat);
  const privado = msg.chat.type === 'private';
  const fromId = msg.from && msg.from.id;
  if (!grupo && !privado) return;
  let st = {};
  try { st = (await callRpc('bot_comandos_status', { p_token: BOT_SYNC_TOKEN, p_meta: metaUsuario(msg.from), p_dias: 7 })) || {}; }
  catch (err) { console.error('bot_comandos_status:', err.message); }
  const socio = !!st.socio || ehDono(fromId);
  const pediuTudo = /^tud[oa]$/i.test((String(text).split(/\s+/)[1] || '').trim());
  const tudo = socio && (pediuTudo || (privado && !grupo));
  const msgs = montarComandos(tudo ? null : grupo, st, { tudo });
  if (pediuTudo && !socio) msgs.push('🔒 A lista de todos os grupos é só para os sócios.');
  for (const m of msgs) for (const p of splitMessage(m)) await sendTelegram(chatId, p);
}

const vendasDoDia = {};

function registrarVenda(modelo, qtd) {
  const key = modelo || '(sem modelo)';
  vendasDoDia[key] = (vendasDoDia[key] || 0) + qtd;
  console.log(`[venda] +${qtd} ${key} | total dia: ${vendasDoDia[key]} | vendasDoDia=${JSON.stringify(vendasDoDia)}`);
}

function resetVendasDoDia() {
  for (const k of Object.keys(vendasDoDia)) delete vendasDoDia[k];
}

// `dia` (ISO) é o dia da loja que está fechando. Às 3h é o de ontem.
async function vendasDoDiaBanco(dia) {
  try {
    const d = await callRpc('bot_vendas_dia', { p_token: BOT_SYNC_TOKEN, p_dia: dia });
    if (!d || d.ok === false || !Array.isArray(d.modelos)) return null;
    return d.modelos.map(m => [m.modelo, Number(m.qtd) || 0]);
  } catch (err) {
    console.error('bot_vendas_dia:', err.message);
    return null;
  }
}

// Estoque dividido: cada grupo recebe as vendas e a comissão do SEU vendedor,
// e o total do time no fim. false = não deu (cai no resumo único de sempre).
async function enviarResumoVendasDividido(dia) {
  const est = await estadoEstoque();
  if (!est.dividido || !est.estoques.some(e => e.chat_id)) return false;
  let d;
  try { d = await callRpc('bot_vendas_dia_estoques', { p_token: BOT_SYNC_TOKEN, p_dia: dia }); }
  catch (err) { console.error('bot_vendas_dia_estoques:', err.message); return false; }
  if (!d || d.ok === false || !Array.isArray(d.estoques)) return false;
  const data = dia.split('-').reverse().join('/');
  const com = await dadosComissao(dia, { sistema: true });
  const blocoTime = await textoComissaoRelatorio(dia);
  const totalTime = d.estoques.reduce((a, e) => a + (Number(e.total) || 0), 0);
  for (const e of d.estoques) {
    if (!e.chat_id) continue;
    const linhas = [`📊 *RESUMO DE VENDAS – ${escapeMd(String(e.nome))}*`, data, ''];
    if (!(e.modelos || []).length) {
      linhas.push('Nenhuma venda registrada neste grupo hoje.');
    } else {
      linhas.push('Saídas do dia:');
      for (const m of e.modelos) linhas.push(`📦 ${escapeMd(m.modelo)} — ${m.qtd} un`);
      linhas.push('', `Total do ${escapeMd(String(e.nome))}: *${e.total}* unidades`);
    }
    const v = com && (com.vendedores || []).find(x => String(x.nome || '').trim().toLowerCase() === String(e.nome).trim().toLowerCase());
    if (v) linhas.push('', `💰 *Comissão do ${escapeMd(String(e.nome))}* no período: ${v.unidades_mes ?? 0} pods · *R$ ${fmtBR(v.comissao)}*`);
    linhas.push('', '👥 *TIME*', `Saíram hoje, somando os dois: *${totalTime}* unidades`, blocoTime);
    for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(e.chat_id, p);
  }
  return true;
}

async function enviarResumoVendas(dia = ontemISO()) {
  if (await enviarResumoVendasDividido(dia)) return;
  const data = dia.split('-').reverse().join('/');
  // O banco é a fonte (sobrevive a reinício e já tira o que foi desfeito pelo
  // /correção). Sem a RPC, cai no contador da memória, como era antes.
  const doBanco = await vendasDoDiaBanco(dia);
  const entries = (doBanco || Object.entries(vendasDoDia)).sort((a, b) => b[1] - a[1]);
  const linhas = ['📊 *RESUMO DE VENDAS – 015 PODS*', data, ''];
  if (!entries.length) {
    linhas.push('Nenhuma venda registrada hoje.');
  } else {
    linhas.push('Saídas do dia:');
    let total = 0;
    for (const [modelo, qtd] of entries) {
      linhas.push(`📦 ${escapeMd(modelo)} — ${qtd} un`);
      total += qtd;
    }
    linhas.push('', `Total: *${total}* unidades saíram hoje`);
  }
  // Bloco final: comissão (com cabeçalho de FECHAMENTO no último dia do período).
  // O caixa do dia NÃO vem aqui: dinheiro da loja é do grupo de faturamento,
  // que recebe o resumo dele no mesmo horário (enviarFaturamentoDiario).
  linhas.push('', await textoComissaoRelatorio(dia));
  await sendVendas(linhas.join('\n'));
}

// Fechamento diário às 3h, quando o dia da loja vira. Pede os números do dia
// que ACABOU (ontem) e só depois zera o contador em memória — os dois juntos,
// num cron só: em crons separados, no mesmo minuto, a ordem não é garantida.
const CRON_RESUMO_VENDAS = '0 3 * * *';

cron.schedule(CRON_RESUMO_VENDAS, async () => {
  try { await enviarResumoVendas(ontemISO()); }
  catch (err) { console.error('Erro no resumo de vendas:', err); }
  finally {
    resetVendasDoDia();
    console.log('vendasDoDia resetado');
  }
}, { timezone: 'America/Sao_Paulo' });

cron.schedule(CRON_FATURAMENTO, async () => {
  await comChave('auto:faturamento', async () => {
    try { await enviarFaturamentoDiario(ontemISO()); }
    catch (err) { console.error('Erro no faturamento diário:', err); }
  });
  await comChave('auto:sem_pagamento', async () => {
    try { await enviarSemPagamentoDia(ontemISO()); }
    catch (err) { console.error('Erro na lista sem pagamento:', err); }
  });
}, { timezone: 'America/Sao_Paulo' });

// Cobrança das vendas sem pagamento (60 min depois da baixa), nos horários em
// que o serviço fica acordado.
const CRON_COBRANCA = '*/5 0-3,10-23 * * *';
cron.schedule(CRON_COBRANCA, () => comChave('cobranca', async () => {
  try { await enviarCobrancas(); }
  catch (err) { console.error('Erro na cobrança:', err); }
}), { timezone: 'America/Sao_Paulo' });

cron.schedule(CRON_LEMBRETE_CHIPS, async () => {
  try { await enviarLembreteChips(); }
  catch (err) { console.error('Erro no lembrete dos chips:', err); }
}, { timezone: 'America/Sao_Paulo' });

// Lembrete de tarefas de hora em hora: desligado na limpeza de 05/12/2026.

cron.schedule(CRON_RELATORIO_SEMANAL, async () => {
  try { await enviarRelatorioSemanal(); }
  catch (err) { console.error('Erro no relatório semanal:', err); }
}, { timezone: 'America/Sao_Paulo' });

const LEMBRETE_SEMANAL = '📸 *FECHAMENTO SEMANAL – 015 PODS*\nÉ terça-feira! Hora de atualizar as fotos do estoque.\n\nPor favor, envie a foto de cada modelo em estoque e depois mande /estoque para conferir a lista.';

cron.schedule('0 10 * * 2', async () => {
  try { await sendVendas(LEMBRETE_SEMANAL); }
  catch (err) { console.error('Erro no lembrete semanal:', err); }
}, { timezone: 'America/Sao_Paulo' });

const KEEPALIVE_URL = 'https://zero15pods-bot.onrender.com/ping';

// Até 3h50: o fechamento das 3h precisa do serviço acordado.
cron.schedule('*/10 0-3,10-23 * * *', async () => {
  try {
    const fetch = (await import('node-fetch')).default;
    const resp = await fetch(KEEPALIVE_URL);
    console.log(`keepalive ${KEEPALIVE_URL} -> ${resp.status}`);
  } catch (err) {
    console.error('Erro no keepalive:', err.message);
  }
}, { timezone: 'America/Sao_Paulo' });

// ---------------------------------------------------------------------------
// ESTOQUE 2 — grupo "estoque atualizado"
//
// O grupo é achado pelo NOME (o bot já está nele): na primeira mensagem que
// chega de um grupo desconhecido com "estoque atualizado" no título, o id vai
// pra integration_config e daí em diante vale pelo id (renomear não quebra).
// Lá dentro só se mexe no Estoque 2: entrada (+), saída sem venda (/tirar) e
// /levar (Estoque 2 -> loja). Venda (-) é recusada: nada aqui vira comissão.
// ---------------------------------------------------------------------------

// Nomes aceitos (sem maiúscula, acento nem emoji). O grupo real se chama
// "Estoque secundario"; "estoque atualizado" era como foi pedido.
const NOMES_GRUPO_ESTOQUE2 = ['estoque atualizado', 'estoque secundario', 'estoque 2'];

// "2026-11-19T02:46:00Z" -> "18/11" (dia em São Paulo).
function dataSP(valor) {
  const d = new Date(valor);
  if (Number.isNaN(d.getTime())) return String(valor ?? '');
  return d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' });
}

function tituloEhEstoque2(titulo) {
  const t = semAcento(String(titulo || '')).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return NOMES_GRUPO_ESTOQUE2.some(n => t.includes(n));
}

// true quando este chat é o grupo do Estoque 2. `conhecidos` = ids dos outros
// grupos do bot: nenhum deles vira Estoque 2, mesmo que alguém o renomeie.
async function ehGrupoEstoque2(chat, conhecidos) {
  if (!chat || chat.type === 'private') return false;
  const id = String(chat.id);
  const salvo = (await lerConfig(CONFIG_GRUPO_ESTOQUE2)).trim();
  if (salvo) return salvo === id;
  if (conhecidos.includes(id) || !tituloEhEstoque2(chat.title)) return false;
  const ok = await gravarConfig(CONFIG_GRUPO_ESTOQUE2, id);
  if (ok) {
    await sendTelegram(id, '✅ Este grupo agora é o *Estoque 2*. O que for lançado aqui mexe só no Estoque 2 (não na loja).\n\n' + AJUDA_ESTOQUE2);
  }
  return ok;
}

const AJUDA_ESTOQUE2 = [
  '📦 *Estoque 2 — comandos* (mexem só no Estoque 2; nada aqui é venda nem comissão)',
  '➕ Entrada: `+5 Ignite V400 Ice Menthol` (ou `Ignite V400 Ice Menthol 5`)',
  '➖ Descontar: `-2 Ignite V400 Ice Menthol` (ou `/tirar 2 Ignite V400 Ice Menthol`)',
  '🚚 Levar pra loja: `/levar Ignite V400 Ice Menthol 3 pro Gabriel` — ou o nome numa linha e os itens embaixo',
  '📋 Ver: `/estoque` · `/zerados` · `/baixo` · `/reposicao` (entradas dos últimos 30 min)',
  '🛠️ Corrigir: `/correção` lista os lançamentos de hoje; `/correção 3` desfaz o 3',
].join('\n');

function msgFalhaProduto(r) {
  const input = r.input || '(item)';
  if (r.status === 'nao_encontrado') {
    if (r.fora_de_linha) return msgForaDeLinha(input, r.fora_de_linha);
    return `Produto não encontrado: "${input}"`;
  }
  if (r.status === 'ambiguo') {
    const ops = (r.matches || []).slice(0, 8).map(m => `• ${m.model} – ${m.flavor}`).join('\n');
    return `"${input}" bate com mais de um produto. Seja mais específico:\n${ops}`;
  }
  if (r.status === 'qtd_invalida') return `Quantidade inválida em "${input}"`;
  if (r.status === 'estoque_insuficiente') return `${r.model} – ${r.flavor}: o Estoque 2 só tem ${r.saldo}`;
  return r.erro || `Não processado: "${input}"`;
}

// Entrada (+) e saída (/tirar) no Estoque 2. `itens` = [{ produto, qty }].
async function moverEstoque2(chatId, itens, from) {
  if (!itens.length) return;
  const d = await callRpc('bot_estoque2_mover', { p_token: BOT_SYNC_TOKEN, p_items: itens, p_meta: metaUsuario(from) });
  const linhas = [];
  const entradas = [];
  for (const r of (d && d.resultados) || []) {
    if (r.direction === 'entrada' || r.direction === 'saida') {
      const sinal = r.direction === 'entrada' ? `+${r.qty}` : `-${r.qty}`;
      linhas.push(`✅ Estoque 2: ${r.model} ${r.flavor} agora tem ${r.saldo} (${sinal})`);
      if (r.direction === 'entrada') entradas.push({ flavor_id: r.flavor_id, qty: r.qty });
    } else {
      linhas.push(`❌ ${msgFalhaProduto(r)}`);
    }
  }
  if (linhas.length) await sendTelegram(chatId, linhas.join('\n'));
  if (entradas.length) await avisarChegada(chatId, entradas);
}

// "/levar Ignite V400 Ice Menthol 3" (quantidade no fim ou no começo; uma
// linha por item). Sem número = 1.
function parseLevar(texto) {
  const corpo = String(texto || '').replace(/^\/levar(@\S+)?/i, '');
  const itens = [];
  for (const bruta of corpo.split('\n')) {
    const l = bruta.trim().replace(/^[-+•]\s*/, '');
    if (!l) continue;
    let m = l.match(/^(.*\S)\s+(\d+)$/);
    if (m) { itens.push({ produto: m[1].trim(), qty: parseInt(m[2], 10) }); continue; }
    m = l.match(/^(\d+)\s*x?\s+(.*\S)$/i);
    if (m) { itens.push({ produto: m[2].trim(), qty: parseInt(m[1], 10) }); continue; }
    itens.push({ produto: l, qty: 1 });
  }
  return itens.filter(i => i.produto && i.qty > 0);
}

// /levar em várias linhas no formato da contagem ("Modelo:" + "N sabor"), ou
// uma linha por item ("Modelo Sabor N"). Devolve { itens, naoReconhecidos }.
async function itensDoLevar(text) {
  const corpo = String(text || '').replace(/^\/levar(@\S+)?/i, '');
  if (!corpo.split('\n').some(l => /:\s*$/.test(l.trim()))) return { itens: parseLevar(text), naoReconhecidos: [] };
  const { itens } = parseContagem(corpo);
  const ligados = await ligarAoCadastro(itens.map(i => ({ modelo: i.modelo, sabor: i.sabor, qtd: i.qtd })), await lerCadastro(), await lerApelidos());
  const out = [];
  const nao = [];
  ligados.forEach((it, k) => {
    if (it.sistema) out.push({ modelo: it.sistema.modelo, sabor: it.sistema.sabor, qty: itens[k].qtd });
    else nao.push(`${itens[k].modelo}: ${itens[k].linha}`);
  });
  return { itens: out, naoReconhecidos: nao };
}

// Avisa o grupo de entradas da loja (REPOSIÇÃO) o que chegou do Estoque 2.
async function avisarReposicaoLevado(chatOrigem, levados, por) {
  if (!levados.length || String(chatOrigem) === REPOSICAO_CHAT_ID) return;
  const total = levados.reduce((a, r) => a + (Number(r.qtd) || 0), 0);
  const linhas = [`🚚 *Chegou do Estoque 2* — ${total} un${por ? ` (por ${escapeMd(por)})` : ''}`,
    ...levados.map(r => `• ${r.qtd} ${escapeMd(r.modelo)} ${escapeMd(r.sabor)} — loja agora tem ${r.loja}`)];
  for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(REPOSICAO_CHAT_ID, p);
}

// /levar com o estoque dividido: para qual dos dois vai? Vale o nome escrito
// ("/levar ... pro Gabriel", ou "Gabriel" numa linha); sem nome, o bot pergunta.
const perguntasLevar = new Map();
function separarEstoqueDoLevar(text, est) {
  const linhas = String(text || '').split('\n');
  const args = linhas[0].replace(/^\/levar(@\S+)?\s*/i, '');
  if (args && ehLinhaDeEstoque(args, est)) {
    return { texto: ['/levar', ...linhas.slice(1)].join('\n'), nome: estoqueDoTexto(args, est) };
  }
  const fim = linhas[0].match(/^(.*\S)\s+(?:pro|pra|para|p\/)\s+(?:o\s+|a\s+)?(?:estoque\s+(?:d[oa]\s+)?)?([A-Za-zÀ-ÿ]+)\s*$/i);
  if (fim && estoqueDoTexto(fim[2], est)) {
    return { texto: [fim[1], ...linhas.slice(1)].join('\n'), nome: estoqueDoTexto(fim[2], est) };
  }
  const k = linhas.findIndex((l, n) => n > 0 && ehLinhaDeEstoque(l.replace(/^(?:pro|pra|para)\s+(?:o\s+|a\s+)?/i, ''), est));
  if (k > 0) {
    const nome = estoqueDoTexto(linhas[k].replace(/^(?:pro|pra|para)\s+(?:o\s+|a\s+)?/i, ''), est);
    return { texto: linhas.filter((_, n) => n !== k).join('\n'), nome };
  }
  return { texto: text, nome: null };
}
// Resposta à pergunta "para o estoque de quem vai?". true = a mensagem era a resposta.
async function responderPerguntaLevar(chatId, fromId, text, cmd, msg) {
  const k = `${chatId}:${fromId}`;
  const pend = perguntasLevar.get(k);
  if (!pend) return false;
  if (pend.expira < Date.now()) { perguntasLevar.delete(k); return false; }
  if (!text || cmd.startsWith('/') || /^[-+]/.test(text) || /\d/.test(text) || text.split(/\s+/).length > 6 || arquivoComprovante(msg)) return false;
  const est = await estadoEstoque();
  const nome = estoqueDoTexto(text, est);
  perguntasLevar.delete(k);
  if (!nome) {
    if (pend.tentativas >= 1) { await sendTelegram(chatId, '⚠️ Não entendi para qual estoque. *Nada foi levado.* Mande o /levar de novo com o nome.'); return true; }
    perguntasLevar.set(k, { ...pend, tentativas: pend.tentativas + 1 });
    await sendTelegram(chatId, `🤔 Não entendi. Responda só o nome: ${est.estoques.map(e => e.nome).join(' ou ')}.`);
    return true;
  }
  await handleLevar(chatId, pend.text, pend.from, { estoque: nome });
  return true;
}

async function handleLevar(chatId, text, from, opts = {}) {
  const estL = await estadoEstoque();
  let destino = opts.estoque || null;
  if (estL.dividido && !destino) {
    const sep = separarEstoqueDoLevar(text, estL);
    text = sep.texto;
    destino = sep.nome;
  }
  const { itens, naoReconhecidos } = await itensDoLevar(text);
  if (estL.dividido && !destino && itens.length) {
    perguntasLevar.set(`${chatId}:${from && from.id}`, { text, from, tentativas: 0, expira: Date.now() + PERGUNTA_ESTOQUE_MS });
    await sendTelegram(chatId, `📦 Para o estoque de quem vai? Responda só o nome: ${estL.estoques.map(e => e.nome).join(' ou ')}.`);
    return;
  }
  if (destino) { const ctxL = contextoErro.getStore(); if (ctxL) ctxL.estoque = destino; }
  if (!itens.length && !naoReconhecidos.length) {
    await sendTelegram(chatId, 'Uso: `/levar Ignite V400 Ice Menthol 3` — ou `/levar` e embaixo `Ignite 40K:` / `2 Blueberry`. Tira do Estoque 2 e põe na loja.');
    return;
  }
  const d = itens.length ? await callRpc('bot_estoque2_levar', { p_token: BOT_SYNC_TOKEN, p_items: itens, p_meta: metaUsuario(from) }) : { resultados: [] };
  const ok = [];
  const erros = [];
  for (const r of (d && d.resultados) || []) {
    if (r.status === 'ok') ok.push({ modelo: r.model, sabor: r.flavor, qtd: r.qty, loja: r.loja, estoque2: r.estoque2 });
    else if (r.status === 'erro') erros.push(`${r.model} ${r.flavor}: ${r.erro}`);
    else erros.push(msgFalhaProduto(r));
  }
  for (const x of naoReconhecidos) erros.push(`Não reconheci: ${x}`);
  const linhas = [];
  if (ok.length === 1 && !erros.length) {
    const r = ok[0];
    linhas.push(`✅ ${r.modelo} ${r.sabor}: ${r.qtd} do Estoque 2 pra loja. Loja agora tem ${r.loja} · Estoque 2 agora tem ${r.estoque2}`);
  } else {
    if (ok.length) {
      linhas.push(`🚚 *Levado do Estoque 2 pra loja:* ${ok.reduce((a, r) => a + r.qtd, 0)} un`);
      for (const r of ok) linhas.push(`✅ ${r.qtd} ${r.modelo} ${r.sabor} — loja ${r.loja} · Estoque 2 ${r.estoque2}`);
    }
    if (erros.length) linhas.push(...(ok.length ? [''] : []), '❌ *Não passou:*', ...erros.map(e => `• ${e}`));
  }
  if (destino && ok.length) linhas.push(`📦 Entrou no estoque do *${escapeMd(destino)}*.`);
  for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(chatId, p);
  await avisarReposicaoLevado(chatId, ok, nomeAutor(from));
}

async function handleEstoque2Lista(chatId, filtro) {
  const todos = await callRpc('bot_estoque2_ler', { p_token: BOT_SYNC_TOKEN });
  const lista = (Array.isArray(todos) ? todos : []).filter(it => filtro === 'zerados' ? it.qtd <= 0 : filtro === 'baixo' ? it.qtd === 1 : it.qtd > 0);
  if (!lista.length) {
    await sendTelegram(chatId, filtro === 'zerados' ? '📦 Nenhum sabor zerado no Estoque 2.' : filtro === 'baixo' ? '📦 Nenhum sabor com 1 no Estoque 2.' : '📦 O Estoque 2 está vazio.');
    return;
  }
  const grupos = new Map();
  for (const it of lista) {
    if (!grupos.has(it.modelo)) grupos.set(it.modelo, []);
    grupos.get(it.modelo).push(it);
  }
  const total = lista.reduce((a, it) => a + (Number(it.qtd) || 0), 0);
  const titulo = filtro === 'zerados' ? `🔴 *ESTOQUE 2 — zerados* (${lista.length})`
    : filtro === 'baixo' ? `🟡 *ESTOQUE 2 — só 1* (${lista.length})`
      : `📦 *ESTOQUE 2* — ${lista.length} sabores · ${total} un em ${grupos.size} modelos`;
  const blocos = [titulo];
  for (const [modelo, its] of grupos) {
    blocos.push(`*${escapeMd(modelo)}*\n` + its.map(it => filtro === 'zerados' ? escapeMd(it.sabor) : `${it.qtd} ${escapeMd(it.sabor)}`).join('\n'));
  }
  for (const parte of dividirBlocos(blocos)) await sendTelegram(chatId, parte);
}

const ROTULO_MOV_E2 = { entrada: 'entrada', saida: 'saída', ajuste: 'atualizar', para_loja: 'levado p/ loja', planilha: 'contagem' };
const correcaoE2 = new Map(); // chatId -> [ids na ordem da lista]

async function handleCorrecaoEstoque2(chatId, text, from) {
  const n = parseInt((text.split(/\s+/)[1] || ''), 10);
  if (!n) {
    const movs = (await callRpc('bot_estoque2_movimentos', { p_token: BOT_SYNC_TOKEN, p_minutos: null })) || [];
    const vivos = movs.filter(m => !m.desfeito);
    if (!vivos.length) { await sendTelegram(chatId, '🛠️ Nenhum lançamento no Estoque 2 hoje.'); return; }
    correcaoE2.set(String(chatId), vivos.map(m => m.id));
    const linhas = ['🛠️ *Lançamentos de hoje no Estoque 2*'];
    vivos.forEach((m, i) => {
      const hora = new Date(m.quando).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
      linhas.push(`${i + 1}. ${hora} ${m.delta > 0 ? '+' : ''}${m.delta} ${escapeMd(m.modelo)} ${escapeMd(m.sabor)} _(${ROTULO_MOV_E2[m.tipo] || m.tipo}${m.quem ? `, ${escapeMd(m.quem)}` : ''})_`);
    });
    linhas.push('', '_Para desfazer: /correção N_');
    for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(chatId, p);
    return;
  }
  const ids = correcaoE2.get(String(chatId));
  if (!ids) { await sendTelegram(chatId, 'Mande `/correção` primeiro para ver a lista numerada.'); return; }
  const id = ids[n - 1];
  if (!id) { await sendTelegram(chatId, `❌ Não existe o número ${n} na lista. Mande /correção de novo.`); return; }
  const d = await callRpc('bot_estoque2_desfazer', { p_token: BOT_SYNC_TOKEN, p_mov: id, p_meta: metaUsuario(from) });
  if (!d || d.ok === false) { await sendTelegram(chatId, `❌ ${(d && d.erro) || 'Não consegui desfazer.'}`); return; }
  await sendTelegram(chatId, `↩️ Desfeito: ${d.delta > 0 ? '+' : ''}${d.delta} ${d.modelo} ${d.sabor}. Estoque 2 agora tem ${d.saldo}.`);
}

async function handleReposicaoEstoque2(chatId) {
  const movs = ((await callRpc('bot_estoque2_movimentos', { p_token: BOT_SYNC_TOKEN, p_minutos: 30 })) || [])
    .filter(m => m.tipo === 'entrada' && !m.desfeito);
  if (!movs.length) { await sendTelegram(chatId, 'Nenhuma entrada no Estoque 2 nos últimos 30 minutos.'); return; }
  const linhas = ['📦 *ENTRADAS NO ESTOQUE 2 (últimos 30 min)*', ...movs.map(m => `+${m.delta} ${escapeMd(m.modelo)} ${escapeMd(m.sabor)} (fica ${m.saldo})`)];
  for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(chatId, p);
}

async function handleAtualizarEstoque2(chatId, text, from) {
  const [it] = parseLevar(text.replace(/^\/atualizar(@\S+)?/i, '/levar'));
  const m = String(text).trim().match(/\s(\d+)\s*$/);
  if (!it || !m) { await sendTelegram(chatId, 'Uso: `/atualizar Ignite V400 Ice Menthol 10` — o Estoque 2 passa a ter 10 desse sabor.'); return; }
  const r = await callRpc('bot_estoque2_definir', { p_token: BOT_SYNC_TOKEN, p_item: { produto: it.produto }, p_qtd: parseInt(m[1], 10), p_meta: metaUsuario(from) });
  if (!r || r.status !== 'ok') { await sendTelegram(chatId, `❌ ${msgFalhaProduto(r || {})}`); return; }
  await sendTelegram(chatId, `✅ Estoque 2: ${r.model} ${r.flavor} agora tem ${r.saldo} (antes ${r.antes})`);
}

// Mensagem do grupo do Estoque 2. Mesma escrita do grupo principal, mas só
// mexe no Estoque 2: nada aqui é venda, comissão ou faturamento.
async function handleGrupoEstoque2(chatId, text, cmd, msg) {
  if (await responderPerguntaLevar(chatId, msg.from && msg.from.id, text, cmd, msg)) return;
  if (cmd === '/levar') { await handleLevar(chatId, text, msg.from); return; }
  if (cmd === '/tirar') {
    const itens = parseLevar(text.replace(/^\/tirar(@\S+)?/i, '/levar'));
    if (!itens.length) { await sendTelegram(chatId, 'Uso: `/tirar 2 Ignite V400 Ice Menthol` — desconta do Estoque 2 (não é venda).'); return; }
    await moverEstoque2(chatId, itens.map(i => ({ produto: i.produto, qty: -i.qty })), msg.from);
    return;
  }
  if (cmd === '/atualizar') { await handleAtualizarEstoque2(chatId, text, msg.from); return; }
  if (cmd === '/contagem') { await handleContagem(chatId, text, msg.from); return; }
  if (cmd === '/estoque' || cmd === '/estoque2') { await handleEstoque2Lista(chatId); return; }
  if (cmd === '/zerados') { await handleEstoque2Lista(chatId, 'zerados'); return; }
  if (cmd === '/baixo') { await handleEstoque2Lista(chatId, 'baixo'); return; }
  if (cmd === '/reposicao') { await handleReposicaoEstoque2(chatId); return; }
  if (ehComandoCorrecao(cmd)) { await handleCorrecaoEstoque2(chatId, text, msg.from); return; }
  if (cmd === '/start' || cmd === '/ajuda') { await sendTelegram(chatId, AJUDA_ESTOQUE2); return; }
  if (cmd.startsWith('/')) {
    if (['/troca', '/consignado', '/poddomes', '/atacado', '/comissao', '/caixa', '/faturamento'].includes(cmd)) {
      await sendTelegram(chatId, '⛔ Esse comando não vale no Estoque 2 (aqui não tem venda). Use o grupo de vendas ou de reposição.');
    }
    return;
  }

  // "+N produto", "-N produto" e "produto N" — uma por linha.
  const itens = [];
  for (const l of text.split('\n').map(x => x.trim()).filter(Boolean)) {
    const m = l.match(/^([+-])\s*(\d+)\s+(.+)$/);
    if (m) {
      const q = parseInt(m[2], 10);
      if (q > 0) itens.push({ produto: extrairAtacado(m[3].trim()).desc, qty: m[1] === '-' ? -q : q });
      continue;
    }
    if (/^[+-]/.test(l)) { itens.push({ produto: l.slice(1).trim(), qty: 0 }); continue; }
    const sem = parseLinhaReposicaoSemPrefixo(l);
    if (sem) {
      const k = sem.match(/^\+(\d+)\s+(.+)$/);
      itens.push({ produto: k[2], qty: parseInt(k[1], 10) });
    }
  }
  await moverEstoque2(chatId, itens, msg.from);
}

// ---------------------------------------------------------------------------
// Chegada do pedido: toda entrada (+) abate dos pedidos feitos ("✅ Pedido
// feito") e o bot mostra o que chegou e o que ainda falta vir.
// ---------------------------------------------------------------------------
async function avisarChegada(chatId, entradas) {
  const itens = entradas.filter(e => e && e.flavor_id && e.qty > 0);
  if (!itens.length) return;
  let d = null;
  try {
    d = await callRpc('bot_reposicao_chegou', { p_token: BOT_SYNC_TOKEN, p_itens: itens });
  } catch (err) {
    console.error('bot_reposicao_chegou:', err.message);
    return;
  }
  for (const p of (d && d.pedidos) || []) {
    const quando = dataSP(p.feito_em);
    if (p.completo) {
      await sendTelegram(chatId, `📬 Pedido de ${quando}: chegou tudo (${p.chegou} de ${p.pedido} un). ✅`);
      continue;
    }
    const faltam = (p.faltam || []).map(f => `• ${f.qtd} ${escapeMd(f.modelo)} ${escapeMd(f.sabor)}`);
    const corte = faltam.length > 25 ? [...faltam.slice(0, 25), `… e mais ${faltam.length - 25}`] : faltam;
    await sendTelegram(chatId, [`📬 Pedido de ${quando}: chegou ${p.chegou} de ${p.pedido} un.`, '*Faltou vir:*', ...corte].join('\n'));
  }
}

// ---------------------------------------------------------------------------
// /pedido em 3 partes: Buscar no Estoque 2 / Pedido ao fornecedor / Ninguém
// tem. A conta é do banco (bot_reposicao_criar), que também guarda a rodada
// para os botões ("rp:l|f|c:<id>") agirem nela depois.
// ---------------------------------------------------------------------------
const LISTA_VELHA_DIAS = 3;
const MAX_NINGUEM = 40;

async function enviarComBotoes(chatId, texto, botoes) {
  const corpo = { chat_id: chatId, text: texto, parse_mode: 'Markdown', reply_markup: { inline_keyboard: botoes } };
  let r = await telegramApi('sendMessage', corpo);
  if (!r.ok) {
    console.error('enviarComBotoes markdown:', r.description);
    delete corpo.parse_mode;
    r = await telegramApi('sendMessage', corpo);
    if (!r.ok) console.error('enviarComBotoes texto puro:', r.description);
  }
  return r;
}

function blocosPorModelo(itens, linha) {
  const grupos = new Map();
  for (const it of itens || []) {
    if (!grupos.has(it.modelo)) grupos.set(it.modelo, []);
    grupos.get(it.modelo).push(it);
  }
  return [...grupos].map(([modelo, its]) => `*${escapeMd(modelo)}*\n` + its.map(linha).join('\n'));
}

async function handlePedido(chatId, text, from) {
  const { detalhe, semanas } = parseArgsPedido(text);
  let r = null;
  try {
    r = await callRpc('bot_reposicao_criar', { p_token: BOT_SYNC_TOKEN, p_por: nomeAutor(from) || null, p_semanas: semanas });
  } catch (err) {
    console.error('bot_reposicao_criar:', err.message);
    await sendTelegram(chatId, rpcAusente(err.message)
      ? '⚠️ A RPC `bot_reposicao_criar` não existe no banco — falta rodar o SQL da reposição.'
      : '⚠️ Erro ao montar o pedido. Tente de novo em instantes.');
    return;
  }
  if (!r || r.ok === false) {
    await sendTelegram(chatId, `⚠️ ${(r && (r.erro || r.msg)) || 'Não consegui montar o pedido.'}`);
    return;
  }

  const buscar = r.buscar || [];
  const pedir = r.pedir || [];
  const ninguem = r.ninguem || [];
  const soma = l => l.reduce((a, it) => a + (Number(it.qtd) || 0), 0);
  const extra = it => detalhe ? ` _(tem ${it.estoque} · vendeu ${it.vendas})_` : '';

  // Aviso da lista do fornecedor
  const avisos = [];
  if (!r.lista) avisos.push('⚠️ Nenhuma lista do fornecedor importada: tudo que o Estoque 2 não cobre ficou em "Ninguém tem". Use /fornecedor.');
  else if (Number(r.lista.dias) > LISTA_VELHA_DIAS) {
    avisos.push(`⚠️ A lista do fornecedor tem ${r.lista.dias} dias (de ${dataSP(r.lista.importada_em)}). Mande uma nova com /fornecedor.`);
  }
  await sendTelegram(chatId, [
    '🧾 *REPOSIÇÃO*',
    `📦 Buscar no Estoque 2: *${soma(buscar)} un* · 🛒 Pedir: *${soma(pedir)} un* · ❌ Ninguém tem: *${soma(ninguem)} un*`,
    `_Zerados primeiro, do que mais vende ao que menos vende, até 2 por sabor (vendas de ${semanas} semanas)._`,
    ...(avisos.length ? ['', ...avisos] : []),
  ].join('\n'));

  // 1) Buscar no Estoque 2
  if (buscar.length) {
    const partes = dividirBlocos([`📦 *Buscar no Estoque 2* (${soma(buscar)} un)`,
      ...blocosPorModelo(buscar, it => `${it.qtd} ${escapeMd(it.sabor)} _(tem ${it.estoque2} lá)_${extra(it)}`)]);
    for (const p of partes.slice(0, -1)) await sendTelegram(chatId, p);
    await enviarComBotoes(chatId, partes[partes.length - 1], [[{ text: '✅ Confirmar que levou', callback_data: `rp:l:${r.id}` }]]);
  } else {
    await sendTelegram(chatId, '📦 *Buscar no Estoque 2:* nada — o Estoque 2 não tem nenhum dos que faltam.');
  }

  // 2) Pedido ao fornecedor (mensagem pronta pra copiar)
  if (pedir.length && r.mensagem) {
    const msgForn = String(r.mensagem);
    const copiar = msgForn.length <= 256
      ? { text: '📋 Copiar', copy_text: { text: msgForn } }
      : { text: '📋 Copiar', callback_data: `rp:c:${r.id}` };
    const botoes = [[copiar, { text: '✅ Pedido feito', callback_data: `rp:f:${r.id}` }]];
    const cab = `🛒 *Pedido ao fornecedor* (${soma(pedir)} un)`;
    const corpo = '```\n' + msgForn.replace(/`/g, "'") + '\n```';
    if (cab.length + corpo.length + 2 <= 3800) {
      await enviarComBotoes(chatId, `${cab}\n${corpo}`, botoes);
    } else {
      await sendTelegram(chatId, cab);
      const pedacos = splitMessage(msgForn, 3700);
      for (const p of pedacos.slice(0, -1)) await sendTelegram(chatId, '```\n' + p.replace(/`/g, "'") + '\n```');
      await enviarComBotoes(chatId, '```\n' + pedacos[pedacos.length - 1].replace(/`/g, "'") + '\n```', botoes);
    }
  } else {
    await sendTelegram(chatId, '🛒 *Pedido ao fornecedor:* nada a pedir.');
  }

  // 3) Ninguém tem (com sugestão do mesmo modelo)
  if (ninguem.length) {
    const lista = ninguem.slice(0, MAX_NINGUEM);
    const blocos = [`❌ *Ninguém tem* (${soma(ninguem)} un em ${ninguem.length} sabores)`,
      ...blocosPorModelo(lista, it => {
        const s = it.sugestao;
        const sug = s ? ` → leve *${escapeMd(s.sabor)}* (vende ${s.vendas}, tem no ${s.onde})` : '';
        return `${it.qtd} ${escapeMd(it.sabor)} _(vendeu ${it.vendas})_${sug}`;
      })];
    if (ninguem.length > MAX_NINGUEM) blocos.push(`… e mais ${ninguem.length - MAX_NINGUEM} sabores — a lista inteira está no sistema (Estoque > Reposição).`);
    for (const p of dividirBlocos(blocos)) await sendTelegram(chatId, p);
  }
}

// Botões do /pedido. `rp:l` levou, `rp:f` pedido feito, `rp:c` copiar (texto puro).
async function handleCallbackReposicao(cq) {
  const data = String(cq.data || '');
  const m = data.match(/^rp:([lfc]):([0-9a-f-]{36})$/);
  const msg = cq.message || {};
  const chatId = msg.chat && msg.chat.id;
  const responder = (texto, alerta = false) => telegramApi('answerCallbackQuery', { callback_query_id: cq.id, text: texto, show_alert: alerta });
  if (!m || chatId == null) { await responder(''); return; }

  const pedidosId = await chatPedidos();
  const noLugar = (pedidosId && String(chatId) === String(pedidosId)) ||
    (msg.chat.type === 'private' && String(cq.from && cq.from.id) === LUCAS_USER_ID);
  if (!noLugar) { await responder('Esse botão só vale no grupo de pedidos.', true); return; }

  const [, acao, id] = m;
  const por = nomeAutor(cq.from) || null;

  if (acao === 'c') {
    const d = await callRpc('bot_reposicao_mensagem', { p_token: BOT_SYNC_TOKEN, p_id: id });
    await responder('Mandei a mensagem sozinha: segure nela e copie.');
    if (d && d.mensagem) await telegramApi('sendMessage', { chat_id: chatId, text: d.mensagem });
    return;
  }

  if (acao === 'l') {
    const d = await callRpc('bot_reposicao_levou', { p_token: BOT_SYNC_TOKEN, p_id: id, p_por: por });
    if (!d || d.ok === false) { await responder((d && d.erro) || 'Não consegui confirmar.', true); return; }
    await responder('Transferência feita.');
    await telegramApi('editMessageReplyMarkup', { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } });
    const linhas = [`🚚 *Levado do Estoque 2 pra loja* (por ${escapeMd(por || '?')})`];
    for (const it of d.levados || []) linhas.push(`✅ ${escapeMd(it.modelo)} ${escapeMd(it.sabor)}: ${it.qtd} — loja agora tem ${it.loja} · Estoque 2 agora tem ${it.estoque2}`);
    for (const it of d.falhou || []) linhas.push(`❌ ${escapeMd(it.modelo)} ${escapeMd(it.sabor)}: ${escapeMd(it.erro || 'não deu')}`);
    for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(chatId, p);
    await avisarReposicaoLevado(chatId, d.levados || [], por);
    return;
  }

  // acao === 'f'
  const d = await callRpc('bot_reposicao_feito', { p_token: BOT_SYNC_TOKEN, p_id: id, p_por: por });
  if (!d || d.ok === false) { await responder((d && d.erro) || 'Não consegui registrar.', true); return; }
  await responder('Pedido registrado.');
  // Tira só o "Pedido feito"; o "Copiar" continua.
  const teclado = ((msg.reply_markup && msg.reply_markup.inline_keyboard) || [])
    .map(linha => linha.filter(b => b.callback_data !== cq.data)).filter(l => l.length);
  await telegramApi('editMessageReplyMarkup', { chat_id: chatId, message_id: msg.message_id, reply_markup: { inline_keyboard: teclado } });
  await sendTelegram(chatId, `📝 Pedido registrado em ${dataSP(d.feito_em)} por ${escapeMd(por || '?')} (${d.unidades} un). Quando a mercadoria entrar (+), eu marco o que chegou e mostro o que faltou vir.`);
}

// ---------------------------------------------------------------------------
// Lista do fornecedor colada no SISTEMA (Estoque > Reposição > "Colar nova"):
// o sistema põe na fila (fornecedor_colagens) e o bot lê do mesmo jeito que o
// /fornecedor. Roda quando o sistema chama POST /fornecedor-fila e, de reserva,
// a cada minuto.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// /contagem (grupo do Estoque 2): SUBSTITUI o saldo inteiro do Estoque 2.
//   Ignite 40K:          <- título do modelo (termina com ":")
//   1 Blueberry          <- quantidade na frente do sabor
//   1 Grape + Menthol    <- dual flavor: "+" separa os dois sabores
//   ESGOTADO             <- o modelo fica zerado
//   ESTOQUE TOTAL ...    <- resumo no fim: ignorado (só serve de conferência)
// Os nomes passam pela mesma ligação da lista do fornecedor. O que não for
// reconhecido NÃO entra e aparece na resposta.
// ---------------------------------------------------------------------------
function parseContagem(texto) {
  const itens = [];
  const esgotados = [];
  let modelo = null;
  let totalLista = null;
  for (const bruta of String(texto || '').replace(/^\/contagem(@\S+)?/i, '').split('\n')) {
    const l = limparNome(bruta).replace(/^[•*\-–—]\s*/, '').trim();
    if (!l) continue;
    if (/^estoque\s+total/i.test(semAcento(l))) {
      const n = l.match(/(\d+)/);
      if (n) totalLista = parseInt(n[1], 10);
      break;
    }
    if (/:\s*$/.test(l)) { modelo = l.replace(/:\s*$/, '').trim(); continue; }
    if (/^esgotad[oa]s?$/i.test(l)) { if (modelo) esgotados.push(modelo); continue; }
    const m = l.match(/^(\d+)\s*x?\s+(.*\S)$/i);
    if (!m || !modelo) continue;
    const sabor = m[2].replace(/\s*\+\s*/g, ' / ').trim();
    itens.push({ modelo, sabor, qtd: parseInt(m[1], 10), linha: l });
  }
  return { itens, esgotados, totalLista };
}

async function handleContagem(chatId, text, from) {
  const { itens, esgotados, totalLista } = parseContagem(text);
  if (!itens.length && !esgotados.length) {
    await sendTelegram(chatId, 'Uso: `/contagem` e embaixo a lista:\n`Ignite 40K:`\n`1 Blueberry`\n`2 Grape + Menthol`\n`ESGOTADO` zera o modelo. O saldo do Estoque 2 é SUBSTITUÍDO pela contagem.');
    return;
  }
  const ligados = await ligarAoCadastro(itens.map(i => ({ modelo: i.modelo, sabor: i.sabor, qtd: i.qtd })), await lerCadastro(), await lerApelidos());
  const pItens = [];
  const naoReconhecidos = [];
  ligados.forEach((it, k) => {
    if (it.sistema) pItens.push({ modelo: it.sistema.modelo, sabor: it.sistema.sabor, qtd: itens[k].qtd });
    else naoReconhecidos.push(`${itens[k].modelo}: ${itens[k].linha}`);
  });
  const d = await callRpc('bot_estoque2_contagem', { p_token: BOT_SYNC_TOKEN, p_itens: pItens, p_meta: metaUsuario(from) });
  if (!d || d.ok === false) { await sendTelegram(chatId, `⚠️ ${(d && d.erro) || 'Não consegui gravar a contagem.'}`); return; }
  for (const x of d.nao_encontrados || []) naoReconhecidos.push(`${x.modelo}: ${x.qtd} ${x.sabor}`);
  const lidas = itens.reduce((a, i) => a + i.qtd, 0);
  const linhas = [
    `📦 *Contagem do Estoque 2 gravada:* ${d.total} unidades em ${d.modelos} modelos (${d.sabores} sabores).`,
    '_O saldo anterior foi substituído. O estoque da loja não mudou._',
  ];
  if (totalLista != null && totalLista !== d.total) linhas.push(`⚠️ A lista dizia ESTOQUE TOTAL ${totalLista}; as linhas somam ${lidas}.`);
  if (esgotados.length) linhas.push(`Esgotado: ${esgotados.map(escapeMd).join(', ')}`);
  if (naoReconhecidos.length) {
    const n = naoReconhecidos.length;
    linhas.push('', `❓ *Não reconheci (${n}) — não entraram:*`, ...naoReconhecidos.slice(0, 40).map(x => `• ${escapeMd(x)}`));
    if (n > 40) linhas.push(`… e mais ${n - 40}`);
  }
  for (const p of splitMessage(linhas.join('\n'))) await sendTelegram(chatId, p);
}

// Fila de mensagens do banco (bot_mensagens_fila): avisos que o sistema ou o
// Claude deixam para o bot mandar num grupo. Olhada a cada minuto.
async function enviarFilaMensagens() {
  let lista = [];
  try {
    lista = await callRpc('bot_mensagens_pegar', { p_token: BOT_SYNC_TOKEN });
  } catch (err) {
    if (!rpcAusente(err.message)) console.error('bot_mensagens_pegar:', err.message);
    return;
  }
  for (const m of Array.isArray(lista) ? lista : []) {
    let destino = m.chat_id;
    if (!destino && m.config_key) destino = (await lerConfig(m.config_key)).trim();
    if (destino) await sendTelegram(destino, m.texto);
  }
}

let filaFornecedorRodando = false;
async function processarFilaFornecedor() {
  if (filaFornecedorRodando) return;
  filaFornecedorRodando = true;
  try {
    for (let n = 0; n < 5; n++) {
      const item = await callRpc('bot_fornecedor_fila_pegar', { p_token: BOT_SYNC_TOKEN });
      if (!item || !item.id) break;
      let res = null;
      try {
        res = await importarListaFornecedor(item.texto);
      } catch (err) {
        console.error('fila fornecedor:', err.message);
        res = { ok: false, texto: `Erro ao ler a lista: ${err.message}` };
      }
      await callRpc('bot_fornecedor_fila_fim', { p_token: BOT_SYNC_TOKEN, p_id: item.id, p_ok: !!res.ok, p_resumo: res.texto.replace(/[*_`\\]/g, '') });
      const pedidosId = await chatPedidos();
      if (pedidosId && res.ok) await sendTelegram(pedidosId, `📋 *Lista nova do fornecedor (colada no sistema)*\n${res.texto}`);
    }
  } catch (err) {
    console.error('processarFilaFornecedor:', err.message);
  } finally {
    filaFornecedorRodando = false;
  }
}

const processedIds = new Set();

// Nome de cada grupo em que o bot está (tabela bot_chats). É por ele que se
// acha um grupo pelo nome ("estoque atualizado") sem ninguém mandar /chatid.
// Grava no máximo uma vez a cada 10 min por chat; falha nunca para a mensagem.
const CHAT_VISTO_MS = 10 * 60 * 1000;
const chatVisto = new Map(); // chatId -> { at, titulo }
async function registrarChat(chat) {
  if (!chat || chat.id == null || chat.type === 'private') return;
  const id = String(chat.id);
  const titulo = String(chat.title || '');
  const antes = chatVisto.get(id);
  if (antes && antes.titulo === titulo && Date.now() - antes.at < CHAT_VISTO_MS) return;
  chatVisto.set(id, { at: Date.now(), titulo });
  try {
    await callRpc('bot_chat_visto', { p_token: BOT_SYNC_TOKEN, p_chat_id: id, p_titulo: titulo, p_tipo: chat.type || '' });
  } catch (err) {
    console.error('bot_chat_visto:', err.message);
  }
}

// --- Grupo que mudou de número / grupo que o bot não reconhece (11/12/2026) ---
// Quando um grupo vira supergrupo (mudar nome, permissões ou histórico pode
// fazer isso), o Telegram dá a ele um número NOVO e manda um aviso: no grupo
// velho (migrate_to_chat_id) e no novo (migrate_from_chat_id). Em 10/12 os
// dois "Comprovantes" mudaram assim e o bot passou a ignorar tudo deles em
// silêncio. Agora: troca o número em todo lugar (bot_grupo_migrou) e avisa o dono.
const migracoesFeitas = new Set();
function aplicarGruposMigrados(mapa) {
  if (!mapa) return;
  if (mapa[VENDAS_CHAT_ID]) VENDAS_CHAT_ID = String(mapa[VENDAS_CHAT_ID]);
  if (mapa[REPOSICAO_CHAT_ID]) REPOSICAO_CHAT_ID = String(mapa[REPOSICAO_CHAT_ID]);
}
async function carregarGruposMigrados() {
  try { aplicarGruposMigrados(await callRpc('bot_grupos_migrados', { p_token: BOT_SYNC_TOKEN })); }
  catch (err) { console.error('bot_grupos_migrados:', err.message); }
}

// Aviso para o dono: no privado; se o Telegram recusar (ele nunca abriu o
// privado com o bot), vai para o grupo de faturamento.
async function avisarDono(texto) {
  const r = await postTelegram('sendMessage', { chat_id: ADMIN_USER_ID, text: texto, parse_mode: 'Markdown' }).catch(() => null);
  if (r && r.ok) return true;
  const r2 = await postTelegram('sendMessage', { chat_id: ADMIN_USER_ID, text: texto }).catch(() => null);
  if (r2 && r2.ok) return true;
  const fat = await chatFaturamento().catch(() => null);
  if (fat) { await sendTelegram(fat, texto); return true; }
  console.error('avisarDono: não consegui avisar (privado recusado e sem grupo de faturamento)');
  return false;
}

async function tratarGrupoMigrado(msg) {
  let velho, novo;
  if (msg.migrate_to_chat_id != null) { velho = String(msg.chat.id); novo = String(msg.migrate_to_chat_id); }
  else if (msg.migrate_from_chat_id != null) { velho = String(msg.migrate_from_chat_id); novo = String(msg.chat.id); }
  else return false;
  const k = `${velho}>${novo}`;
  if (migracoesFeitas.has(k)) return true;
  migracoesFeitas.add(k);
  const titulo = String(msg.chat.title || '');
  aplicarGruposMigrados({ [velho]: novo });
  let r = null;
  try { r = await callRpc('bot_grupo_migrou', { p_token: BOT_SYNC_TOKEN, p_velho: velho, p_novo: novo, p_titulo: titulo || null }); }
  catch (err) { console.error('bot_grupo_migrou:', err.message); }
  _estadoEstoque = null; _estadoEstoqueEm = 0; cacheConfig.clear(); gruposRecusados.clear();
  const nome = escapeMd(titulo || 'sem nome');
  if (r && r.ok) {
    if (r.ja) return true; // o outro aviso da mesma troca já fez e avisou
    const t = r.trocados || {};
    const partes = [];
    if (t.estoques) partes.push(`grupo do estoque${r.estoque ? ' do ' + escapeMd(String(r.estoque)) : ''}`);
    if (t.vendas) partes.push(`${t.vendas} vendas`);
    if (t.comprovantes) partes.push(`${t.comprovantes} comprovantes`);
    if (t.config) partes.push(`configuração (${escapeMd(String(t.config))})`);
    const outros = Object.keys(t).filter(x => !['estoques', 'vendas', 'comprovantes', 'config'].includes(x));
    if (outros.length) partes.push(outros.map(x => `${t[x]} ${x.replace(/_/g, ' ')}`).join(', '));
    await avisarDono([
      `🔁 O grupo *${nome}* mudou de número no Telegram (virou supergrupo).`,
      `Antigo: \`${velho}\` → novo: \`${novo}\`.`,
      partes.length ? `Já atualizei: ${partes.join('; ')}.` : 'Nada no sistema usava o número antigo.',
      'O bot continua atendendo o grupo normalmente. Só o número mudou: valores, estoque e comissão ficaram iguais.',
    ].join('\n'));
  } else {
    migracoesFeitas.delete(k); // o aviso do outro grupo tenta de novo
    console.error(`grupo mudou de número e não consegui atualizar: ${velho} -> ${novo} (${titulo})`);
    await avisarDono([
      `⚠️ O grupo *${nome}* mudou de número no Telegram (\`${velho}\` → \`${novo}\`) e eu NÃO consegui atualizar o sistema.`,
      'Até corrigir, o que for mandado lá pode não ser lançado. Peça a correção.',
    ].join('\n'));
  }
  return true;
}

// Mensagem de grupo que o bot não atende: não some em silêncio. Registra e
// avisa o dono, no máximo uma vez a cada 30 min por grupo quando parece
// trabalho (foto, documento, linha de venda/entrada, comando) e uma vez por
// dia quando é só conversa.
const AVISO_DESCONHECIDO_TRABALHO_MS = 30 * 60 * 1000;
const AVISO_DESCONHECIDO_CONVERSA_MS = 24 * 60 * 60 * 1000;
const gruposDesconhecidos = new Map(); // chatId -> { avisadoEm, trabalhoEm, n }
async function avisarGrupoDesconhecido(msg, text) {
  if (!msg || !msg.chat || msg.chat.type === 'private') return;
  if (msg.from && msg.from.is_bot) return;
  const id = String(msg.chat.id);
  const extras = await Promise.all(['telegram_grupo_disparo', 'tarefas_grupo', 'telegram_grupo_vendas_antigo'].map(k => lerConfig(k).catch(() => '')));
  if (extras.some(v => v && String(v).trim() === id)) return;
  const arquivo = !!arquivoComprovante(msg);
  const movimento = !!text && String(text).split('\n').some(l => /^\s*[-+]\s*\d/.test(l));
  const comando = !!text && String(text).startsWith('/');
  const trabalho = arquivo || movimento || comando;
  const g = gruposDesconhecidos.get(id) || { avisadoEm: 0, trabalhoEm: 0, n: 0 };
  g.n++;
  const agora = Date.now();
  const avisa = trabalho ? agora - g.trabalhoEm >= AVISO_DESCONHECIDO_TRABALHO_MS : agora - g.avisadoEm >= AVISO_DESCONHECIDO_CONVERSA_MS;
  gruposDesconhecidos.set(id, g);
  if (!avisa) return;
  const n = g.n;
  g.n = 0; g.avisadoEm = agora; if (trabalho) g.trabalhoEm = agora;
  const tipo = arquivo ? 'foto/arquivo (parece comprovante)' : movimento ? 'linha de venda ou entrada' : comando ? 'comando' : 'conversa';
  const titulo = String(msg.chat.title || 'sem nome');
  try {
    await callRpc('bot_erro_registrar', { p_token: BOT_SYNC_TOKEN, p_chave: 'grupo_desconhecido', p_chat: id, p_erro: `Mensagem ignorada de grupo que o bot não atende: "${titulo}" (${tipo}; ${n} desde o último aviso)`.slice(0, 500) });
  } catch (_) { /* o aviso abaixo ainda sai */ }
  await avisarDono([
    `❓ Chegou mensagem de um grupo que o bot *não atende*: *${escapeMd(titulo)}* (\`${id}\`).`,
    `Tipo: ${tipo}.${n > 1 ? ` Mensagens ignoradas desde o último aviso: ${n}.` : ''}`,
    'Nada foi lançado. Se for um grupo de comprovantes que mudou de número, peça a correção (ou mande `/setgrupoestoque Nome` dentro dele).',
  ].join('\n'));
}

// O webhook pode ter sido criado com uma lista fechada de tipos de update; sem
// callback_query os botões não fazem nada. Só mexe se faltar algum.
const UPDATES_NECESSARIOS = ['message', 'edited_message', 'callback_query', 'my_chat_member'];
async function garantirUpdatesWebhook() {
  const info = await telegramApi('getWebhookInfo', {});
  if (!info || !info.ok || !info.result || !info.result.url) return;
  const atuais = info.result.allowed_updates;
  if (!Array.isArray(atuais) || !atuais.length) {
    // Lista vazia = padrão do Telegram (todos menos chat_member etc.): já
    // inclui callback_query e my_chat_member.
    return;
  }
  const faltam = UPDATES_NECESSARIOS.filter(u => !atuais.includes(u));
  if (!faltam.length) return;
  const r = await telegramApi('setWebhook', { url: info.result.url, allowed_updates: [...new Set([...atuais, ...faltam])] });
  console.log(`webhook: acrescentei ${faltam.join(', ')} -> ${r && r.ok ? 'ok' : (r && r.description)}`);
}

// Na subida: o nome dos grupos que o bot já conhece pelo id.
async function registrarChatsConhecidos() {
  const ids = new Set([VENDAS_CHAT_ID, REPOSICAO_CHAT_ID]);
  for (const k of ['telegram_grupo_pedidos', 'telegram_grupo_faturamento', 'telegram_grupo_traducao', 'tarefas_grupo', CONFIG_GRUPO_ESTOQUE2]) {
    const v = (await lerConfig(k)).trim();
    if (v) ids.add(v);
  }
  for (const id of ids) {
    try {
      const r = await telegramApi('getChat', { chat_id: id });
      if (r && r.ok && r.result) await registrarChat(r.result);
    } catch (err) {
      console.error(`getChat ${id}:`, err.message);
    }
  }
}

app.post('/webhook', (req, res) => {
  res.sendStatus(200);
  return contextoErro.run({ chave: 'webhook', chat: null }, () => processarWebhook(req));
});

async function processarWebhook(req) {
  try {
    const body = req.body;
    // Bot adicionado/promovido num grupo: guarda o nome já aí.
    if (body.my_chat_member && body.my_chat_member.chat) {
      await registrarChat(body.my_chat_member.chat);
      return;
    }
    // Botões (inline keyboard) do /pedido.
    if (body.callback_query) {
      const cq = body.callback_query;
      const ctxCq = contextoErro.getStore();
      if (ctxCq) { ctxCq.chave = 'botao:pedido'; ctxCq.chat = cq.message && cq.message.chat && cq.message.chat.id; }
      if (processedIds.has(body.update_id)) return;
      processedIds.add(body.update_id);
      if (String(cq.data || '').startsWith('rp:')) await handleCallbackReposicao(cq);
      else if (String(cq.data || '').startsWith('cx:')) { if (ctxCq) ctxCq.chave = 'botao:correção'; await handleCallbackCorrecao(cq); }
      else await telegramApi('answerCallbackQuery', { callback_query_id: cq.id });
      return;
    }
    const msg = body.message || body.edited_message;
    if (!msg) return;
    await registrarChat(msg.chat);
    if (body.message && (msg.migrate_to_chat_id != null || msg.migrate_from_chat_id != null)) {
      const ctxM = contextoErro.getStore();
      if (ctxM) { ctxM.chave = 'grupo_migrou'; ctxM.chat = String(msg.chat.id); }
      await tratarGrupoMigrado(msg);
      return;
    }

    const updateId = body.update_id;
    if (processedIds.has(updateId)) return;
    processedIds.add(updateId);
    if (processedIds.size > 1000) processedIds.clear();

    // Mensagem EDITADA não roda de novo: o Telegram manda a edição com outro
    // update_id, e refazer a baixa/consignado/anular/+DINHEIRO dobrava venda,
    // estoque e comissão. Só avisa, nos grupos de movimento, o jeito certo.
    if (!body.message) {
      const t = (msg.text || msg.caption || '').trim();
      const k = String(msg.chat && msg.chat.id);
      const e2 = (await lerConfig(CONFIG_GRUPO_ESTOQUE2)).trim();
      const deVendedor = (await estadoEstoque()).estoques.some(e => e.chat_id && String(e.chat_id) === k);
      if ((k === VENDAS_CHAT_ID || k === REPOSICAO_CHAT_ID || deVendedor || (e2 && k === e2)) && /^[-+/]/.test(t)) {
        await sendTelegram(msg.chat.id, '✏️ Editar a mensagem não muda nada no sistema. Se lançou errado, use `/correção` e lance de novo numa mensagem nova.');
      }
      return;
    }

    const chatId = msg.chat.id;
    let text = (msg.text || msg.caption || '').trim();
    // O `if (!text) return` desceu pra depois do gate: comprovante chega SEM
    // legenda, e parar aqui era ignorar a foto inteira.
    let cmd = text ? text.split(/\s+/)[0].toLowerCase().split('@')[0] : '';

    const chatKey = String(chatId);
    const fromId = msg.from && msg.from.id;
    const ctxErro = contextoErro.getStore();
    if (ctxErro) { ctxErro.chat = chatKey; ctxErro.user = fromId; ctxErro.chave = chaveDaMensagem(text, cmd, { arquivo: !!arquivoComprovante(msg) }); }

    // Comando com venda embaixo: nada roda aqui em cima; a resposta sai depois
    // de saber que grupo é (mais abaixo).
    const suspeita = !!body.message && comandoComVendaEmbaixo(text, cmd);
    if (!suspeita) {
    // /comandos (e /ajuda): em qualquer grupo do bot, a lista do que vale ali.
    if (cmd === '/comandos' || cmd === '/ajuda' || cmd === '/start') {
      if (body.message) { registrarUso('/comandos', chatKey); await handleComandos(chatId, text, msg); }
      return;
    }

    const desligado = comandoDesligado(cmd, text);
    if (desligado) {
      if (body.message) { registrarUso(desligado, chatKey); await sendTelegram(chatId, textoDesligado(desligado)); }
      return;
    }

    // BOOTSTRAP: estes dois valem em QUALQUER chat, porque são o que permite
    // configurar um grupo que o bot ainda não atende. Seguros por serem só do
    // dono — chat aleatório não faz o bot falar sem ele.
    if (cmd === '/chatid') { await handleChatId(chatId, msg); return; }
    // /meuid vale em qualquer chat: é como se descobre o id de um sócio pra
    // cadastrar, e ele pode ainda não estar em grupo nenhum do bot.
    // /idgrupo também: é como se confirma o id do grupo de faturamento.
    if (cmd === '/idgrupo') { await sendTelegram(chatId, `🆔 ID deste chat: \`${chatId}\``); return; }
    if (cmd === '/meuid') {
      if (fromId != null) await sendTelegram(chatId, `Seu ID do Telegram: \`${fromId}\``);
      return;
    }
    if (cmd === '/setgrupopedidos') {
      if (ehDono(fromId)) { await handleSetGrupoPedidos(chatId, text, msg.from); return; }
      return;
    }
    if (cmd === '/setgrupoestoque2') {
      if (ehDono(fromId) && msg.chat.type !== 'private') {
        const ok = await gravarConfig(CONFIG_GRUPO_ESTOQUE2, String(chatId));
        await sendTelegram(chatId, ok ? '✅ Este grupo agora é o *Estoque 2*.\n\n' + AJUDA_ESTOQUE2 : '⚠️ Não consegui gravar. Tente de novo.');
      }
      return;
    }
    if (cmd === '/setgrupofaturamento') {
      if (ehDono(fromId)) { await handleSetGrupoFaturamento(chatId, text, msg.from); return; }
      return;
    }
    // /setgrupoestoque Gabriel — liga ESTE grupo ao estoque de um vendedor
    // (reserva: o normal é o bot ligar sozinho pelo nome "Comprovantes <nome>").
    if (cmd === '/setgrupoestoque') {
      if (ehDono(fromId) && msg.chat.type !== 'private') {
        const nomeEst = text.replace(/^\/setgrupoestoque(@\S+)?\s*/i, '').trim();
        let r = null;
        try {
          r = await callRpc('bot_estoque_grupo', { p_token: BOT_SYNC_TOKEN, p_chat_id: chatKey, p_titulo: msg.chat.title || '', p_nome: nomeEst || '?', p_meta: metaUsuario(msg.from) });
        } catch (err) { console.error('bot_estoque_grupo:', err.message); }
        if (r && r.ok) {
          const est = await estadoEstoque(true);
          await sendTelegram(chatId, textoGrupoLigado(r.nome, est.dividido));
        } else {
          await sendTelegram(chatId, `⚠️ ${escapeMd(String((r && r.erro) || 'Não consegui ligar o grupo.'))}\nUse: \`/setgrupoestoque Rodrigo\` ou \`/setgrupoestoque Gabriel\``);
        }
      }
      return;
    }
    if (cmd === '/setgrupotraducao') {
      if (ehDono(fromId)) { await handleSetGrupoTraducao(chatId, text, msg.from); return; }
      return;
    }
    if (cmd === '/setgrupoatualizacoes') {
      if (ehDono(fromId)) { await handleSetGrupoAtualizacoes(chatId, text, msg.from); return; }
      return;
    }

    // Tarefas: valem no grupo de atualizações e no privado do dono; em
    // qualquer outro chat, nem são lidas. Mensagem EDITADA não conta: editar
    // um "/nova" criaria a mesma tarefa duas vezes.
    if (TAREFA_CMDS.has(cmd)) {
      const atualizacoesId = await chatAtualizacoes();
      const aqui = (!!atualizacoesId && chatKey === String(atualizacoesId)) ||
        (msg.chat.type === 'private' && ehDono(fromId));
      if (aqui && body.message) await handleComandoTarefa(chatId, cmd, text, msg);
      return;
    }
    } // fim do if (!suspeita)

    // Os dois grupos, o privado do Lucas e o grupo de pedidos são atendidos;
    // o resto é ignorado.
    const pedidosId = await chatPedidos();
    const faturamentoId = await chatFaturamento();
    const traducaoId = await chatTraducao();
    const isVendasAntigo = chatKey === VENDAS_CHAT_ID;
    const isReposicao = chatKey === REPOSICAO_CHAT_ID;
    const isPrivadoLucas =
      msg.chat.type === 'private' && String(msg.from && msg.from.id) === LUCAS_USER_ID;
    const isPedidos = !!pedidosId && chatKey === String(pedidosId);
    const isFaturamento = !!faturamentoId && chatKey === String(faturamentoId);
    const isTraducao = !!traducaoId && chatKey === String(traducaoId);
    const conhecidos = [VENDAS_CHAT_ID, REPOSICAO_CHAT_ID, pedidosId, faturamentoId, traducaoId, await chatAtualizacoes()]
      .filter(Boolean).map(String);
    const isEstoque2 = !isPrivadoLucas && await ehGrupoEstoque2(msg.chat, conhecidos);
    // Estoque dividido: o grupo "Comprovantes <nome>" é o grupo de vendas
    // daquele vendedor. Com a chave desligada, vendas continua sendo o grupo
    // antigo e os grupos novos só esperam; ligada, o antigo fica para consulta.
    const grupoVend = (isPrivadoLucas || isEstoque2 || isVendasAntigo || isReposicao || isPedidos || isFaturamento || isTraducao)
      ? null : await vendedorDoGrupo(msg.chat, conhecidos);
    const estE = await estadoEstoque();
    const isVendas = estE.dividido ? !!grupoVend : isVendasAntigo;
    const antigoSoConsulta = estE.dividido && isVendasAntigo;
    const grupoEmEspera = !estE.dividido && !!grupoVend;
    const isVendasCmd = isVendas || antigoSoConsulta;
    if (!isVendas && !isVendasAntigo && !grupoVend && !isReposicao && !isPrivadoLucas && !isPedidos && !isFaturamento && !isTraducao && !isEstoque2) {
      if (body.message && !conhecidos.includes(chatKey)) await avisarGrupoDesconhecido(msg, text);
      return;
    }
    if (ctxErro) ctxErro.chave = chaveDaMensagem(text, cmd, { arquivo: !!arquivoComprovante(msg), reposicao: isReposicao, traducao: isTraducao, estoque2: isEstoque2 });
    registrarUso(ctxErro ? ctxErro.chave : null, chatKey);

    // Grupo do Estoque 2: só mexe no Estoque 2 (nunca na loja, nunca venda).
    if (isEstoque2) {
      if (text) await handleGrupoEstoque2(chatId, text, cmd, msg);
      return;
    }

    // Grupo novo antes da virada / grupo antigo depois dela: nada de baixa,
    // entrada nem comprovante. Comando (/) segue; conversa fica quieta.
    if ((grupoEmEspera || antigoSoConsulta) && !cmd.startsWith('/')) {
      const ehMovimento = !!text && text.split('\n').some(l => /^\s*[-+]\s*\S/.test(l));
      if (arquivoComprovante(msg) || ehMovimento) {
        await sendTelegram(chatId, grupoEmEspera ? AVISO_GRUPO_EM_ESPERA : AVISO_GRUPO_ANTIGO);
      }
      return;
    }

    if (suspeita) {
      await sendTelegram(chatId, AVISO_COMANDO_COM_VENDA);
      return;
    }

    if (body.message && await responderPerguntaLevar(chatId, fromId, text, cmd, msg)) return;

    // Resposta à pergunta "De qual estoque é?": mensagem curta, sem número,
    // de quem foi perguntado. O banco entende o nome do jeito que vier.
    const pendEst = perguntaEstoquePendente(chatKey, fromId);
    if (pendEst && text && !cmd.startsWith('/') && !/^[-+]/.test(text) && !/\d/.test(text)
        && text.split(/\s+/).length <= 6 && !arquivoComprovante(msg)) {
      perguntasEstoque.delete(`${chatKey}:${fromId}`);
      if (ctxErro) ctxErro.estoque = text;
      await handleMovimentos(chatId, pendEst.lines, pendEst.messageId, pendEst.forcarAtacado, pendEst.msgComprovante, pendEst.from,
        { estoque: text, compPronto: pendEst.compPronto, tentativas: pendEst.tentativas, meia: pendEst.meia });
      return;
    }

    // resposta à pergunta "Qual foi o motivo?" de uma troca
    if (body.message && msg.reply_to_message && text && !cmd.startsWith('/')) {
      const chaveTroca = `${chatId}:${msg.reply_to_message.message_id}`;
      const idsTroca = trocasSemMotivo.get(chaveTroca);
      if (idsTroca) { await handleMotivoTroca(chatId, text, idsTroca, chaveTroca); return; }
    }

    // Comprovante: foto/PDF no grupo de VENDAS.
    //   sem legenda          -> só o comprovante
    //   legenda de movimento -> a baixa E o comprovante, numa resposta só
    //                           (é o caso mais comum: o atendente manda a foto
    //                           já com a baixa escrita na legenda)
    //   legenda de comando   -> o comando manda; a foto é só anexo
    // Grupos de PEDIDOS e FATURAMENTO são só de comando: não mexem em estoque
    // nem em caixa. Sem esta barreira a baixa caía no galho do privado lá
    // embaixo (`permitidas`) e era processada como se fosse o grupo de vendas.
    const soComandos = isPedidos || isFaturamento || isTraducao;
    const recusaSoComandos = isPedidos
      ? '⛔ Esse grupo é só para montar pedido ao fornecedor. Baixa de estoque e comprovante vão no grupo de VENDAS.'
      : isTraducao
        ? '⛔ Esse grupo é só para traduzir a lista do fornecedor. Baixa de estoque e comprovante vão no grupo de VENDAS.'
        : '⛔ Esse grupo é só para os números do faturamento. Baixa de estoque e comprovante vão no grupo de VENDAS.';

    // Foto sem legenda de comando nesses grupos: recusa em vez de sumir calado.
    if (soComandos && arquivoComprovante(msg) && !cmd.startsWith('/')) {
      await sendTelegram(chatId, recusaSoComandos);
      return;
    }

    const temComprovante = !!(isVendas && arquivoComprovante(msg));
    if (temComprovante && !text) {
      await handleComprovante(chatId, msg);
      return;
    }

    if (!text) return;

    // "/meia" JUNTO COM A VENDA (10/12/2026): a linha "/meia" pode vir em
    // qualquer lugar da mensagem (ou da legenda do comprovante). Ela sai do
    // texto aqui, a venda segue o caminho normal e já entra dividida. Antes o
    // "/meia" na primeira linha virava comando, as linhas da venda eram
    // ignoradas e o bot respondia "não achei venda". É a ÚNICA exceção da
    // proteção contra texto colado: qualquer outro comando no meio barra.
    let meiaJunto = false;
    const legendaMeia = cmd === '/meia';
    if (body.message && (isVendas || isPrivadoLucas)) {
      const sm = separarControleMeia(text);
      if (sm.controle && sm.temItem) {
        meiaJunto = true;
        text = sm.texto;
        cmd = text.split(/\s+/)[0].toLowerCase().split('@')[0];
      }
    }

    // "/meia desfazer" (ou /meia fora do grupo de vendas) com venda embaixo:
    // o /meia junto não se aplicou, então a venda seria ignorada. Avisa.
    if (!meiaJunto && body.message && comandoComVendaEmbaixo(text, cmd, { contarMeia: true })) {
      await sendTelegram(chatId, AVISO_COMANDO_COM_VENDA);
      return;
    }

    // A foto viaja junto pro fluxo de movimento; comando (/) não leva.
    // Exceção: legenda começando com "/atacado" — é o jeito de lançar atacado
    // que o /ajuda ensina, e o comprovante sumia calado justamente aí.
    const legendaAtacado = RE_CONTROLE_ATACADO.test(text);
    const msgComprovante = temComprovante && (!cmd.startsWith('/') || legendaAtacado || legendaMeia) ? msg : null;

    // Onde /fornecedor, /apelido e /pedido valem.
    const pedidosAqui = podePedidos(chatKey, isPrivadoLucas, pedidosId);
    // Onde /faturamento e /relatorio mes valem.
    const faturamentoAqui = podeFaturamento(chatKey, isPrivadoLucas, faturamentoId);

    // A lista colada depois do /fornecedor vem ANTES de tudo: ela tem dezenas
    // de linhas em bullet, e várias começam com "-" — no fluxo normal a
    // primeira delas cairia direto na rota de baixa de estoque.
    if (!cmd.startsWith('/') && consumirFornecedorPendente(chatKey, fromId, text)) {
      await handleFornecedor(chatId, text, msg.from);
      return;
    }

    // No grupo de tradução, lista colada JÁ BASTA — é um grupo dedicado a isso.
    // Vem antes da rota de movimento porque item em bullet ("- 2 grape ice")
    // começa com "-" e cairia na baixa de estoque. Mensagem sem item nenhum
    // segue o fluxo normal (conversa fica quieta, comando funciona).
    if (isTraducao && !cmd.startsWith('/') && parseListaTraducao(text).length) {
      await sendTelegram(chatId, '🚫 A tradução de lista foi desligada. O pedido ao fornecedor agora é só na tela do sistema.');
      return;
    }

    // Entrada com o nome do estoque em cima da lista ("Gabriel" e os itens
    // embaixo): a linha do nome sai do texto e diz ao banco onde entra.
    let estoqueCabecalho = null;
    if ((isReposicao || isPrivadoLucas) && !cmd.startsWith('/') && text.includes('\n')) {
      const [l1, ...resto] = text.split('\n');
      if (ehLinhaDeEstoque(l1, estE) && resto.join('').trim()) {
        estoqueCabecalho = estoqueDoTexto(l1, estE);
        text = resto.join('\n').trim();
        if (ctxErro) ctxErro.estoque = estoqueCabecalho;
      }
    }

    // "/atacado" (ou "atacado") numa linha própria é CABEÇALHO, não comando,
    // quando a mensagem traz itens embaixo. Era exatamente este o bug: o
    // comando vencia, as linhas de baixa sumiam SEM AVISO e o bot ainda ia
    // mexer na venda ANTERIOR — pedido não debitado e comissão marcada errada.
    const { controle: controleAtacado, linhas: linhasSemControle } = separarControleAtacado(text);
    const temItem = linhasSemControle.some(l => l.charAt(0) === '-' || l.charAt(0) === '+');
    // "Venda balcão\n-1 Ignite Grape": a 1ª linha é texto, mas tem item embaixo.
    // Antes a mensagem inteira sumia calada. Linhas sem sinal são ignoradas.
    const itemNoMeio = !isReposicao && !cmd.startsWith('/') && linhasSemControle.some(l => /^[-+]\s*\d/.test(l));

    // Movimentos com prefixo: cada grupo aceita só o seu sinal.
    //   VENDAS: só baixa (-). REPOSIÇÃO: só entrada (+). Privado: os dois.
    if (text.charAt(0) === '-' || text.charAt(0) === '+' || (controleAtacado && temItem) || itemNoMeio) {
      // Antes de qualquer parsing: nesses grupos nada de movimento é aceito —
      // nem baixa, nem entrada, nem despesa/dinheiro (que também usam "+").
      if (soComandos) { await sendTelegram(chatId, recusaSoComandos); return; }

      const todas = itemNoMeio && text.charAt(0) !== '-' && text.charAt(0) !== '+'
        ? linhasSemControle.filter(l => l.charAt(0) === '-' || l.charAt(0) === '+')
        : linhasSemControle;

      // Despesa ("+25 ENTREGA"), dinheiro ("+100 DINHEIRO") e os estornos dos
      // dois ("-25 ENTREGA", "-50 DINHEIRO") saem da fila ANTES do estoque: as
      // rotas dividem os prefixos "+" e "-", e sem isso o registro viraria
      // "produto não encontrado" (e ainda levaria bronca de grupo errado no
      // VENDAS). A lista de palavras é buscada UMA vez por mensagem.
      const palavras = await palavrasDespesa();
      const linhas = [];
      const registros = [];
      for (const l of todas) {
        const d = parseRegistroRod(l, palavras);
        if (d) registros.push(d); else linhas.push(l);
      }
      // PROTEÇÃO (05/12/2026): um texto com vários exemplos colado no grupo do
      // vendedor (o manual, por exemplo) não pode virar lançamento. Sinais: linha
      // de entrada de produto ("+5 ...") junto de venda ou dinheiro, ou linha de
      // comando ("/consignado ...") no meio das linhas. Venda com "+DINHEIRO" ou
      // "+ENTREGA" na mesma mensagem é uso normal e continua passando.
      if (isVendas && pareceTextoDeExemplos(linhasSemControle, linhas, registros)) {
        await sendTelegram(chatId, AVISO_TEXTO_EXEMPLOS);
        return;
      }
      const descontos = registros.filter(r => r.tipo === 'desconto');
      const doRod = registros.filter(r => r.tipo !== 'desconto');
      const metaReg = {
        chat_id: chatId, message_id: msg.message_id,
        user_id: fromId, nome: nomeAutor(msg.from),
      };
      // Com /meia junto, as linhas do +DINHEIRO não saem numa mensagem à
      // parte: vão dentro da confirmação única da venda.
      let linhasReg = [];
      if (doRod.length) {
        if (meiaJunto) linhasReg = (await handleRegistrosRod(chatId, doRod, metaReg, { devolver: true })) || [];
        else await handleRegistrosRod(chatId, doRod, metaReg);
      }
      if (descontos.length) await handleDescontos(chatId, descontos, metaReg);

      const baixas = linhas.filter(l => l.startsWith('-'));
      const entradas = linhas.filter(l => l.startsWith('+'));

      if (isVendas && entradas.length) {
        await sendTelegram(chatId, '➕ Reposição é no grupo de reposição. Aqui só venda (-).');
      }
      if (isReposicao && baixas.length) {
        await sendTelegram(chatId, '➖ Venda é no grupo de vendas. Aqui só reposição (+).');
      }

      const permitidas = isVendas ? baixas : isReposicao ? entradas : [...baixas, ...entradas];
      if (meiaJunto) {
        // Sem linha de venda na mensagem ("/meia" + "+100 DINHEIRO"): o /meia
        // vale como sozinho, para a última venda do grupo.
        const temVenda = baixas.length > 0 && (isVendas || isPrivadoLucas);
        let respondeu = false;
        if (temVenda) {
          respondeu = await handleMovimentos(chatId, isVendas ? baixas : permitidas, msg.message_id, controleAtacado, msgComprovante, msg.from,
            { estoque: estoqueCabecalho, meia: true, linhasDepois: linhasReg });
        }
        if (!respondeu && linhasReg.length) await sendTelegram(chatId, linhasReg.join('\n'));
        if (!temVenda) {
          await handleMeia(chatId, '/meia', msg.from, null);
          if (msgComprovante) await handleComprovante(chatId, msg);
        }
        return;
      }
      if (permitidas.length) {
        await handleMovimentos(chatId, permitidas, msg.message_id, controleAtacado, msgComprovante, msg.from, { estoque: estoqueCabecalho });
      } else if (msgComprovante) {
        // Nenhuma linha passou (regra de grupo, formato), mas a foto está aqui:
        // o comprovante não pode ser descartado junto.
        await handleComprovante(chatId, msg);
      } else if (controleAtacado && !registros.length) {
        // Mensagem com cabeçalho de atacado cujas linhas foram todas barradas
        // pela regra de grupo. Ficar calado aqui é como o bug original passou.
        await sendTelegram(chatId, '⚠️ Não processei nenhum item dessa mensagem (veja o aviso de grupo acima). Nada foi marcado como atacado.');
      }
      return;
    }

    // "/atacado" (ou "atacado") SOZINHO: correção da última venda.
    if (controleAtacado && !linhasSemControle.length) {
      await handleAtacado(chatId, msg.from);
      // Foto junto do "/atacado" sozinho: a correção é da venda anterior, mas
      // o comprovante é dinheiro que entrou — não pode sumir.
      if (msgComprovante) await handleComprovante(chatId, msgComprovante);
      return;
    }
    // Cabeçalho de atacado com texto que não é item nenhum: explicar, nunca
    // ficar mudo nem cair na venda anterior.
    if (controleAtacado) {
      await sendTelegram(chatId,
        '🤔 Não reconheci item nenhum nessa mensagem.\n' +
        'Pra lançar: `/atacado` e as linhas de baixa embaixo (`-2 Elfbar 30000 Cherry`).\n' +
        'Pra corrigir a última venda: mande `/atacado` sozinho.');
      if (msgComprovante) await handleComprovante(chatId, msgComprovante);
      return;
    }

    // Foto/PDF com legenda livre ("pix do João") no grupo de vendas: é
    // comprovante. Antes caía em nenhum caminho e o dinheiro sumia do caixa.
    if (msgComprovante && !cmd.startsWith('/')) {
      await handleComprovante(chatId, msgComprovante);
      return;
    }

    // Reposição: linha SEM prefixo que termina em número também é entrada
    // ("Elfbar 40000 ice king 5" = +5). Conversa normal é ignorada.
    if (isReposicao && !cmd.startsWith('/')) {
      const sintetizadas = text
        .split('\n')
        .map(parseLinhaReposicaoSemPrefixo)
        .filter(Boolean);
      if (sintetizadas.length) await handleMovimentos(chatId, sintetizadas, msg.message_id, null, null, msg.from, { estoque: estoqueCabecalho });
      return;
    }

    if (cmd === '/start' || cmd === '/ajuda') { await sendTelegram(chatId, AJUDA); return; }
    if (cmd === '/levar') {
      if (!isReposicao && !isPrivadoLucas) {
        await sendTelegram(chatId, '🚚 O /levar é no grupo de reposição ou no do Estoque 2.');
        return;
      }
      if (body.message) await handleLevar(chatId, text, msg.from);
      return;
    }
    // Estoque dividido: no grupo de um vendedor, mostra o estoque dele; com o
    // nome (`/estoque gabriel`) mostra o daquele; `/estoque total` soma os dois.
    const argsCmd = text.replace(/^\/\S+\s*/, '');
    const estoqueConsulta = estE.dividido && !/\btotal\b/i.test(argsCmd)
      ? (estoqueDoTexto(argsCmd, estE) || grupoVend || null) : null;
    if (cmd === '/estoque' && estE.dividido && isReposicao && !estoqueConsulta && !/\btotal\b/i.test(argsCmd)) {
      await handleEstoqueDividido(chatId, text, estE);
      return;
    }
    if (cmd === '/estoque') { await handleEstoque(chatId, text, estoqueConsulta); return; }
    if (cmd === '/zerados') { await handleZerados(chatId, estoqueConsulta); return; }
    if (cmd === '/baixo') { await handleBaixo(chatId, estoqueConsulta); return; }
    if (cmd === '/ativar') { await handleAtivar(chatId, text, msg.from); return; }
    if (cmd === '/meia') {
      if (!isVendasCmd && !isPrivadoLucas) {
        await sendTelegram(chatId, '🤝 O /meia é no grupo de VENDAS, logo depois da baixa.');
        return;
      }
      if (!body.message) return;
      await handleMeia(chatId, text, msg.from, msg.reply_to_message || null);
      // Foto com a legenda "/meia" sozinha: a divisão é da venda anterior, mas
      // o comprovante é dinheiro que entrou — não pode sumir.
      if (msgComprovante) await handleComprovante(chatId, msgComprovante);
      return;
    }
    // "/relatorio mes" é faturamento, não estoque — e por isso respeita o
    // grupo restrito em vez de responder onde o /relatorio normal responde.
    if (cmd === '/relatorio' && /^mes|^mês/i.test((text.split(/\s+/)[1] || ''))) {
      if (!faturamentoAqui) { await sendTelegram(chatId, AVISO_SO_FATURAMENTO); return; }
      for (const parte of await textosFaturamentoDetalhe(null)) await sendTelegram(chatId, parte);
      return;
    }
    if (cmd === '/relatorio') { await handleRelatorio(chatId); return; }
    if (cmd === '/semana') { await handleRelatorioSemanal(chatId); return; }
    if (cmd === '/reposicao') { await handleReposicao(chatId); return; }
    if (cmd === '/comissao') { await handleComissao(chatId, msg.from); return; }
    if (cmd === '/sou') { await handleSou(chatId, text, msg.from); return; }
    if (cmd === '/despesas') { await handleListaRod(chatId, 'despesa'); return; }
    if (cmd === '/dinheiro') { await handleListaRod(chatId, 'dinheiro'); return; }
    // Valores da loja (painel, parcial, caixa): só no grupo de faturamento ou
    // no privado do dono — nunca no de vendas.
    if (cmd === '/geral' || cmd === '/fechamento' || cmd === '/caixa') {
      if (!faturamentoAqui) { await sendTelegram(chatId, AVISO_SO_FATURAMENTO); return; }
      if (cmd === '/geral') await handleGeral(chatId, msg.from);
      else if (cmd === '/fechamento') await handleFechamentoParcial(chatId, msg.from);
      else await handleCaixa(chatId, text, msg.from);
      return;
    }
    // /anular é liberado (registra o autor); /desanular e /refazerfechamento
    // continuam só do dono — a checagem é feita dentro dos handlers.
    if (cmd === '/anular') { await handleAnular(chatId, text, msg.from); return; }
    if (cmd === '/desanular') { await handleDesanular(chatId, text, fromId); return; }
    if (cmd === '/adicionar') { await handleAdicionar(chatId, text, msg.from); return; }
    if (cmd === '/refazerfechamento') { await handleRefazerFechamento(chatId, text, msg.from); return; }
    if (cmd === '/atacado') { await handleAtacado(chatId, msg.from); return; }
    if (cmd === '/desatacado') { await handleDesatacado(chatId, msg.from); return; }
    if (cmd === '/traduzir') {
      if (!podeTraduzir(chatKey, isPrivadoLucas, traducaoId, pedidosId)) {
        await sendTelegram(chatId, '📋 Esse comando é no grupo de tradução, no de pedidos ou no privado do dono.');
        return;
      }
      await handleTraduzir(chatId, text.replace(/^\/traduzir(@\S+)?[ \t]*/i, ''));
      return;
    }
    if (cmd === '/poddomes') {
      if (!isVendasCmd && !isPrivadoLucas) {
        await sendTelegram(chatId, '🎁 O /poddomes é no grupo de VENDAS.');
        return;
      }
      if (body.message) await handlePodDoMes(chatId, text, msg.from); // editar não conta como novo pedido
      return;
    }
    if (cmd === '/poddomes_desfazer') {
      if (!isVendasCmd && !isPrivadoLucas && !isFaturamento) {
        await sendTelegram(chatId, '🎁 O /poddomes\\_desfazer é no grupo de VENDAS ou de FATURAMENTO.');
        return;
      }
      if (body.message) await handlePodDoMesDesfazer(chatId, text, msg.from);
      return;
    }
    if (cmd === '/stories') {
      if (!isVendasCmd && msg.chat.type !== 'private') {
        await sendTelegram(chatId, '📸 O /stories é no grupo de VENDAS (ou no privado com o bot).');
        return;
      }
      if (body.message) await handleStories(chatId, msg);
      return;
    }
    if (ehComandoCorrecao(cmd)) {
      if (!isVendasCmd && !isPrivadoLucas) {
        await sendTelegram(chatId, '🛠️ O /correção é no grupo de VENDAS.');
        return;
      }
      if (body.message) await handleCorrecao(chatId, text, msg.from);
      return;
    }
    if (cmd === '/troca') {
      if (!isVendasCmd && !isReposicao) {
        await sendTelegram(chatId, '↩️ O /troca é no grupo de VENDAS ou de REPOSIÇÃO.');
        return;
      }
      if (body.message) await handleTroca(chatId, text, msg, 'troca');
      return;
    }
    if (cmd === '/consignado') {
      if (!isVendasCmd && !isReposicao) {
        await sendTelegram(chatId, '📦 O /consignado é no grupo de VENDAS ou de REPOSIÇÃO.');
        return;
      }
      // jeito antigo: /consignado com a palavra "troca" é troca
      if (/\btrocas?\b/i.test(text)) {
        if (body.message) await handleTroca(chatId, text, msg, 'consignado');
        return;
      }
      await handleConsignado(chatId, text);
      return;
    }
    if (cmd === '/faturamento') {
      if (!faturamentoAqui) { await sendTelegram(chatId, AVISO_SO_FATURAMENTO); return; }
      await handleFaturamento(chatId, text);
      return;
    }
    // Aceita as duas grafias: o autocomplete do Telegram não oferece comando
    // com hífen, e quem lembra do nome digita do jeito que quiser.
    if (cmd === '/lembrete-teste' || cmd === '/lembreteteste') {
      await handleLembreteTeste(chatId, msg.from);
      return;
    }
    if (cmd === '/versao') { await handleVersao(chatId, fromId); return; }

    // Pedidos: só no grupo de pedidos e no privado do dono (enquanto a chave
    // não existir, valem onde forem chamados — ver podePedidos).
    if (cmd === '/fornecedor' || cmd === '/apelido' || cmd === '/pedido') {
      if (!pedidosAqui) {
        await sendTelegram(chatId, '📦 Esse comando é no grupo de pedidos (ou no privado do dono).');
        return;
      }
      if (cmd === '/apelido') { await handleApelido(chatId, text, msg.from); return; }
      if (cmd === '/pedido') { await handlePedido(chatId, text, msg.from); return; }

      // /fornecedor: lista na mesma mensagem, ou arma a espera pela próxima.
      const lista = text.replace(/^\/fornecedor(@\S+)?[ \t]*/i, '');
      // Texto colado junto do comando é a lista, seja do tamanho que for. O
      // piso de linhas só vale pra mensagem SEGUINTE, que pode ser conversa.
      if (lista.trim()) { await handleFornecedor(chatId, lista, msg.from); return; }
      if (!ehDono(fromId)) { await sendTelegram(chatId, '⛔ Só o dono pode importar a lista do fornecedor.'); return; }
      armarFornecedorPendente(chatKey, fromId);
      await sendTelegram(chatId, '📋 Manda a lista do fornecedor na próxima mensagem (colada inteira). Expira em 10 min.');
      return;
    }

    // Nenhum comando bateu. Sem isso o bot fica MUDO em comando desconhecido —
    // que é exatamente como um deploy velho se disfarça de bug no código.
    // Só o dono é avisado, pra não encher os grupos com quem digita "/" à toa.
    if (cmd.startsWith('/') && ehDono(fromId)) {
      await sendTelegram(chatId, `❓ Comando não reconhecido: \`${escapeMd(cmd)}\`\n🔖 No ar: commit \`${COMMIT}\`\n\nDisponíveis: ${COMANDOS.join(' ')}`);
    }
  } catch (err) {
    console.error(err);
    try {
      const chatId = (req.body.message || req.body.edited_message || {}).chat?.id;
      if (chatId) {
        await sendTelegram(chatId, err && err.semConexaoTelegram
          ? '⚠️ Não consegui responder aqui. Confira no sistema.'
          : `❌ Erro: ${semToken(err && err.message)}`);
      }
    } catch (err2) {
      // Aqui o bot fica mudo de verdade (nem o aviso de erro saiu): logar é a
      // única pista que sobra.
      console.error('falha ao avisar o chat sobre o erro:', err2.message);
    }
  }
}

app.get('/', (req, res) => res.send('015 Pods Bot online!'));
app.get('/ping', (req, res) => res.status(200).send('OK'));
// O sistema chama isto logo depois de pôr uma lista na fila. Não recebe dado
// nenhum: só manda o bot olhar a fila agora (o cron olha a cada minuto).
app.options('/fornecedor-fila', (req, res) => {
  res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Content-Type' });
  res.sendStatus(204);
});
app.post('/fornecedor-fila', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.status(202).send('ok');
  processarFilaFornecedor();
});
// Mesma info do /versao do Telegram, checável com um curl (sem abrir o Render).
app.get('/versao', (req, res) => res.json({ commit: COMMIT, comandos: COMANDOS }));

// Só sobe o servidor quando executado direto (node index.js). Quando importado
// por um teste, expõe as funções internas sem iniciar o listener.
if (require.main === module) {
  if (!TELEGRAM_TOKEN) {
    console.error('ERRO: env var TELEGRAM_TOKEN não definida (Render > Environment). O bot não sobe sem ela.');
    process.exit(1);
  }
  // Bot de TAREFAS (outro projeto, tarefas.js): só liga com TAREFAS_BOT_TOKEN.
  // Qualquer falha dele fica nele — o bot das lojas sobe do mesmo jeito.
  try { require('./tarefas').ligar(app); } catch (err) { console.error('bot de tarefas não ligou:', err); }
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Bot rodando na porta ${PORT}`));
  // Depois de subir: garante que o webhook recebe os botões (callback_query) e
  // a entrada do bot em grupo (my_chat_member), e guarda o nome dos grupos.
  // Reserva da lista colada no sistema (o normal é o POST /fornecedor-fila).
  cron.schedule('* * * * *', () => { comChave('fila:fornecedor', () => processarFilaFornecedor()); enviarFilaMensagens(); }, { timezone: 'America/Sao_Paulo' });
  setTimeout(() => {
    garantirUpdatesWebhook().catch(err => console.error('webhook updates:', err.message));
    carregarGruposMigrados()
      .then(() => registrarChatsConhecidos())
      .catch(err => console.error('chats conhecidos:', err.message));
  }, 3000);
}

module.exports = {
  estoqueDoTexto,
  separarEstoqueDoLevar,
  comandoDesligado,
  pareceTextoDeExemplos,
  separarControleMeia,
  comandoComVendaEmbaixo,
  ehLinhaDeEstoque,
  textoAtivado,
  semToken,
  splitMessage,
  // Teste: esperas curtas entre as tentativas de envio.
  _esperasTelegramTeste: (ms) => ESPERAS_TELEGRAM_MS.splice(0, ESPERAS_TELEGRAM_MS.length, ...ms),
  _esperasComprovanteTeste: (ms) => ESPERAS_COMPROVANTE_MS.splice(0, ESPERAS_COMPROVANTE_MS.length, ...ms),
  parseContagem,
  handleContagem,
  parseLevar,
  tituloEhEstoque2,
  handleGrupoEstoque2,
  handleLevar,
  handleCallbackReposicao,
  importarListaFornecedor,
  processarFilaFornecedor,
  avisarChegada,
  app,
  parseDesconto,
  handleDescontos,
  textoCobranca,
  enviarCobrancas,
  enviarSemPagamentoDia,
  CRON_COBRANCA,
  readEstoque,
  handleEstoque,
  palavrasNaoPods,
  ehAcompanhamento,
  ordenarSabores,
  porModeloOrdenado,
  handleZerados,
  handleBaixo,
  handleRelatorio,
  handleReposicao,
  handleComissao,
  handleRegistrosRod,
  handleListaRod,
  handleGeral,
  parseRegistroRod,
  palavrasDespesa,
  lerConfig,
  gravarConfig,
  _resetEstadoTeste,
  _gruposMigradosTeste: () => ({ vendas: VENDAS_CHAT_ID, reposicao: REPOSICAO_CHAT_ID }),
  _carregarGruposMigradosTeste: carregarGruposMigrados,
  _esperarFixadaTeste,
  parseListaFornecedor,
  lerListaFornecedor,
  ligarAoCadastro,
  chaveNome,
  chavesModeloSistema,
  partesSistema,
  partesFornecedor,
  escolherModelo,
  pareceListaFornecedor,
  podePedidos,
  parseArgsPedido,
  blocosPedido,
  dividirBlocos,
  handleFornecedor,
  handleApelido,
  handlePedido,
  montarFechamentoTime,
  montarFechamentoSocio,
  linhaAcerto,
  linhasQuebraAtacado,
  extrairAtacado,
  podeMarcarAtacado,
  handleAtacado,
  marcarVendasAtacado,
  descricaoVenda,
  handleDesatacado,
  separarControleAtacado,
  arquivoComprovante,
  legendaEhComando,
  parseJsonModelo,
  valorConfiavel,
  textoComprovanteFaturamento,
  linkMensagem,
  enviarFaturamento,
  handleComprovante,
  textoCaixa,
  handleCaixa,
  chatFaturamento,
  podeFaturamento,
  parseMesComando,
  refMesPedido,
  formatFaturamento,
  ehParcial,
  textoFaturamento,
  textosFaturamentoDetalhe,
  enviarFaturamentoDiario,
  CRON_FATURAMENTO,
  chatTraducao,
  podeTraduzir,
  parseListaTraducao,
  blocosCodigo,
  handleTraduzir,
  destinosLembrete,
  enviarLembreteChips,
  handleLembreteTeste,
  LEMBRETE_CHIPS,
  CRON_LEMBRETE_CHIPS,
  parseValorArg,
  parseConsignado,
  handleConsignado,
  parseTroca,
  handleTroca,
  trocasSemMotivo,
  parsePodDoMes,
  handlePodDoMes,
  handlePodDoMesDesfazer,
  diaLojaISO,
  hojeISO,
  ontemISO,
  CRON_RESUMO_VENDAS,
  periodoDoCiclo,
  handleFechamentoParcial,
  chatAtualizacoes,
  textoFixada,
  escHtml,
  haQuanto,
  parseNumerosTarefa,
  atualizarFixada,
  enviarLembreteTarefas,
  INSTRUCOES_TAREFAS,
  CRON_LEMBRETE_TAREFAS,
  handleCaixaCorrigir,
  nomeAutor,
  fmtValor,
  handleRefazerFechamento,
  parseDataComando,
  handleAnular,
  handleDesanular,
  handleAdicionar,
  parseUnidadesComando,
  textoComissao,
  textoComissaoRelatorio,
  blocoRitmo,
  formatComissao,
  formatComissaoPorQuem,
  handleMovimentos,
  parseMovimentoLine,
  parseLinhaReposicaoSemPrefixo,
  enviarResumoVendas,
  handleRelatorioSemanal,
  enviarRelatorioSemanal,
  montarRelatorioSemanal,
  textoRelatorioSemanal,
  setaTendencia,
  CRON_RELATORIO_SEMANAL,
  mapResultado,
  buildResumoSingle,
  buildResumoMulti,
};
