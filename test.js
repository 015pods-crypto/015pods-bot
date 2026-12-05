// Teste local do bot. Sobe dois servidores falsos — Telegram (captura o que o
// bot mandaria) e Supabase (responde às RPCs) — aponta as env vars para eles e
// dirige o webhook com updates de verdade.
//
// Rodar: node test.js   (não precisa de rede nem de token real)

const http = require('http');
const assert = require('assert');

const enviadas = [];      // mensagens que o bot mandou pro Telegram
const chamadas = [];      // { fn, body } de cada RPC recebida
let respostas = {};       // { [fn]: { status, body } } — o que o Supabase falso devolve
const chamadasTelegram = []; // { metodo, body } de cada chamada à API do Telegram
let respostasTelegram = {};  // { [metodo]: { status, body } } — o que o Telegram falso devolve
let ultimoMsgIdTelegram = 5000;
const chamadasGemini = []; // { url, body } de cada leitura de comprovante
let respostaGemini = null; // o que o Gemini falso devolve (null = valor padrão)
const chamadasClaude = [];  // corpo de cada chamada à API da Anthropic
let respostaClaude = null;  // (body) => { status, body } | null = erro 400 (cai no plano B)

// Envelope de resposta da Messages API com o JSON como texto.
function claudeJson(obj, stop = 'end_turn') {
  return {
    status: 200,
    body: {
      id: 'msg_teste', type: 'message', role: 'assistant', model: 'claude-haiku-4-5-20251001',
      content: [{ type: 'text', text: JSON.stringify(obj) }],
      stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 },
    },
  };
}

// Envelope de resposta do Gemini: o JSON do comprovante vem como TEXTO dentro
// de candidates[0].content.parts[0].text.
function geminiJson(obj) {
  return { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] };
}

function servidorFalso(handler) {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', c => { raw += c; });
      req.on('end', () => handler(req, raw, res));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

let derrubarTelegram = 0;
async function subirFalsos() {
  const telegram = await servidorFalso((req, raw, res) => {
    const url = req.url || '';
    // getFile + download do arquivo: o caminho que o bot usa pra ler comprovante.
    if (url.includes('/getFile')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { file_path: 'photos/comprovante.jpg' } }));
      return;
    }
    if (url.includes('/file/bot')) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      res.end(Buffer.from('bytes-falsos-da-foto'));
      return;
    }
    let corpo;
    try { corpo = JSON.parse(raw); } catch (_) { corpo = { text: raw }; }
    const metodo = url.split('/').pop();
    // Queda de conexão: fecha sem responder (o node-fetch dá "request to ...
    // failed, reason: "). `derrubarTelegram` = quantos envios derrubar.
    if (derrubarTelegram > 0) { derrubarTelegram--; req.socket.destroy(); return; }
    enviadas.push(corpo);
    chamadasTelegram.push({ metodo, body: corpo });
    // Resposta por método (ex.: editMessageText falhando); padrão = ok com um
    // message_id novo, que é o que a lista fixada precisa pra se lembrar.
    const bruta = respostasTelegram[metodo];
    const r = (typeof bruta === 'function' ? bruta(corpo) : bruta) ||
      { status: 200, body: { ok: true, result: { message_id: ++ultimoMsgIdTelegram } } };
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.body));
  });

  const supabase = await servidorFalso((req, raw, res) => {
    const fn = req.url.split('/').pop();
    let body = null;
    try { body = JSON.parse(raw); } catch (_) {}
    chamadas.push({ fn, body, headers: req.headers });
    // Resposta pode ser função de (body): é o que permite a mesma RPC devolver
    // coisas diferentes por p_tipo (bot_despesas_rod despesa vs dinheiro).
    const bruta = respostas[fn];
    const r = (typeof bruta === 'function' ? bruta(body) : bruta) || { status: 200, body: {} };
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.body));
  });

  const gemini = await servidorFalso((req, raw, res) => {
    let body = null;
    try { body = JSON.parse(raw); } catch (_) {}
    chamadasGemini.push({ url: req.url, body });
    const r = respostaGemini || { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.body));
  });

  const claude = await servidorFalso((req, raw, res) => {
    let body = null;
    try { body = JSON.parse(raw); } catch (_) {}
    chamadasClaude.push(body);
    const r = (respostaClaude && respostaClaude(body)) ||
      { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'sem resposta configurada' } } };
    res.writeHead(r.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r.body));
  });

  return {
    claude: `http://127.0.0.1:${claude.address().port}`,
    telegram: `http://127.0.0.1:${telegram.address().port}`,
    supabase: `http://127.0.0.1:${supabase.address().port}`,
    gemini: `http://127.0.0.1:${gemini.address().port}`,
    fechar: () => { telegram.close(); supabase.close(); gemini.close(); claude.close(); },
  };
}

// --- IDs usados nos updates ------------------------------------------------
const DONO = 111;
const FUNCIONARIO = 999;
const GRUPO_VENDAS = -100;
const GRUPO_REPOSICAO = -200;

let updateId = 1;

function update(text, { from = DONO, chat = GRUPO_VENDAS, tipo = 'group', nome } = {}) {
  return {
    update_id: updateId++,
    message: {
      message_id: updateId,
      from: nome ? { id: from, first_name: nome } : { id: from },
      chat: { id: chat, type: tipo },
      text,
    },
  };
}

// Update no grupo de FATURAMENTO, já configurado — é onde valem /caixa,
// /geral e /fechamento.
function updateFat(text, opts = {}) {
  configComFaturamento();
  return update(text, { chat: GRUPO_FATURAMENTO, ...opts });
}

// Mensagem com foto (o Telegram manda várias resoluções; o bot pega a maior)
// ou com documento.
function updateArquivo({ chat = GRUPO_VENDAS, from = DONO, caption, doc, size = 1024 } = {}) {
  const message = {
    message_id: updateId,
    from: { id: from },
    chat: { id: chat, type: 'group' },
  };
  if (caption) message.caption = caption;
  if (doc) message.document = { file_id: 'doc-1', mime_type: doc, file_size: size };
  else {
    message.photo = [
      { file_id: 'foto-peq', file_size: 200 },
      { file_id: 'foto-grande', file_size: size },
    ];
  }
  return { update_id: updateId++, message };
}

// Manda o update e espera o bot responder (o webhook devolve 200 antes de
// processar, então esperamos a mensagem aparecer no Telegram falso).
async function mandar(webhookUrl, upd, { esperaResposta = true } = {}) {
  const antes = enviadas.length;
  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(upd),
  });
  if (!esperaResposta) {
    await new Promise(r => setTimeout(r, 150)); // dá tempo de (não) responder
    return [];
  }
  const limite = Date.now() + 3000;
  while (enviadas.length === antes && Date.now() < limite) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(enviadas.length > antes, `sem resposta do bot para: ${upd.message.text}`);
  return enviadas.slice(antes);
}

// --- Harness ---------------------------------------------------------------
const testes = [];
function teste(nome, fn) { testes.push({ nome, fn }); }

// ---------------------------------------------------------------------------

teste('/anular 2 chama a RPC com autor e responde só o contador', async (ctx) => {
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: true, unidades_anuladas: 2 } };
  const [resp] = await mandar(ctx.webhook, update('/anular 2'));

  const rpc = chamadas.filter(c => c.fn === 'bot_anular_comissao_autor');
  assert.strictEqual(rpc.length, 1, 'deveria chamar bot_anular_comissao_autor uma vez');
  assert.strictEqual(rpc[0].body.p_unidades, 2);
  assert.strictEqual(rpc[0].body.p_token, 'token-de-teste');
  assert.strictEqual(rpc[0].body.p_meta.user_id, String(DONO));

  assert.strictEqual(resp.text, '✂️ 2 unidade(s) descontada(s) da comissão.');
});

// AJUSTE 2: qualquer membro pode anular (só REDUZ a comissão do Rod).
teste('/anular pelo Rodrigo funciona e registra quem apertou', async (ctx) => {
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: true, unidades_anuladas: 1 } };
  const [resp] = await mandar(ctx.webhook, update('/anular 1', { from: FUNCIONARIO, nome: 'Rodrigo' }));

  const rpc = chamadas.filter(c => c.fn === 'bot_anular_comissao_autor');
  assert.strictEqual(rpc.length, 1, 'funcionário deveria conseguir anular');
  assert.strictEqual(rpc[0].body.p_meta.user_id, String(FUNCIONARIO));
  assert.strictEqual(rpc[0].body.p_meta.nome, 'Rodrigo');
  assert.strictEqual(resp.text, '✂️ 1 unidade(s) descontada(s) da comissão. (por Rodrigo)');
});

// Sem o Run do autor aplicado, anular NÃO pode quebrar: cai na RPC antiga.
teste('/anular cai na RPC sem autor se bot_anular_comissao_autor não existe', async (ctx) => {
  respostas.bot_anular_comissao_autor = { status: 404, body: { message: 'Could not find the function' } };
  respostas.bot_anular_comissao = { status: 200, body: { ok: true, unidades_anuladas: 4 } };
  const [resp] = await mandar(ctx.webhook, update('/anular 4', { from: FUNCIONARIO, nome: 'Rodrigo' }));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_anular_comissao').length, 1, 'faltou o fallback');
  assert.strictEqual(resp.text, '✂️ 4 unidade(s) descontada(s) da comissão. (por Rodrigo)');
});

// A RPC virou contador puro. Se um dia voltar a mandar itens/aviso, o bot
// continua respondendo só a linha do contador.
teste('/anular ignora itens e aviso se a RPC mandar', async (ctx) => {
  respostas.bot_anular_comissao_autor = {
    status: 200,
    body: {
      ok: true,
      unidades_anuladas: 3,
      itens: [{ modelo: 'Ignite 5500', sabor: 'Grape Ice', qtd: 3 }],
      aviso: 'A última baixa tinha 3 unidades; foi anulada inteira.',
    },
  };
  const [resp] = await mandar(ctx.webhook, update('/anular 3'));
  assert.strictEqual(resp.text, '✂️ 3 unidade(s) descontada(s) da comissão.');
});

teste('/desanular pelo funcionário é recusado (aumenta comissão: só o dono)', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/desanular 2', { from: FUNCIONARIO }));
  assert.strictEqual(resp.text, '⛔ Só o dono pode desanular comissão.');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_desanular_comissao').length, 0);
});

teste('/anular sem número ou fora de 1..50 mostra o uso', async (ctx) => {
  for (const texto of ['/anular', '/anular abc', '/anular 0', '/anular 51', '/anular -3']) {
    const [resp] = await mandar(ctx.webhook, update(texto));
    assert.strictEqual(resp.text, 'Uso: /anular 10 (1 a 50)', `para: ${texto}`);
  }
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_anular_comissao_autor').length, 0);
});

teste('/desanular sem número mostra o uso', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/desanular'));
  assert.strictEqual(resp.text, 'Uso: /desanular 10 (1 a 50)');
});

teste('/desanular 2 pelo dono devolve as unidades', async (ctx) => {
  respostas.bot_desanular_comissao = { status: 200, body: { ok: true, unidades_reativadas: 2 } };
  const [resp] = await mandar(ctx.webhook, update('/desanular 2'));

  const rpc = chamadas.filter(c => c.fn === 'bot_desanular_comissao');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_unidades, 2);
  assert.strictEqual(resp.text, '↩️ 2 unidade(s) de volta na comissão.');
});

teste('/anular funciona no grupo de reposição e no privado do dono', async (ctx) => {
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: true, unidades_anuladas: 1 } };
  const esperado = '✂️ 1 unidade(s) descontada(s) da comissão.';

  const [noReposicao] = await mandar(ctx.webhook, update('/anular 1', { chat: GRUPO_REPOSICAO }));
  assert.strictEqual(noReposicao.text, esperado);

  const [noPrivado] = await mandar(ctx.webhook, update('/anular 1', { chat: DONO, tipo: 'private' }));
  assert.strictEqual(noPrivado.text, esperado);
});

teste('erro da RPC vira mensagem amigável e o webhook continua vivo', async (ctx) => {
  // 500 não é "RPC ausente": não pode cair no fallback, tem que avisar.
  respostas.bot_anular_comissao_autor = { status: 500, body: { message: 'boom' } };
  const [erro] = await mandar(ctx.webhook, update('/anular 2'));
  assert.ok(erro.text.includes('Erro ao falar com o servidor'), erro.text);
  assert.ok(!erro.text.includes('boom'), 'não deve vazar o erro cru da RPC');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_anular_comissao').length, 0,
    '500 não é RPC ausente — não podia tentar a antiga');

  // ok:false também é tratado
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: false, erro: 'nada a anular' } };
  const [recusa] = await mandar(ctx.webhook, update('/anular 2'));
  assert.ok(recusa.text.includes('nada a anular'), recusa.text);

  // e o bot segue respondendo normalmente depois
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: true, unidades_anuladas: 1 } };
  const [depois] = await mandar(ctx.webhook, update('/anular 1'));
  assert.strictEqual(depois.text, '✂️ 1 unidade(s) descontada(s) da comissão.');
});

// --- Comando desconhecido não pode ficar mudo pro dono ---------------------
// Foi esse silêncio que disfarçou o deploy velho de "bug no /anular".

teste('comando desconhecido responde ao dono, com o commit no ar', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/anularr 24'));
  assert.ok(resp.text.includes('Comando não reconhecido'), resp.text);
  assert.ok(resp.text.includes('/anularr'), resp.text);
  assert.ok(resp.text.includes('commit'), resp.text);
});

teste('comando desconhecido do funcionário segue silencioso (sem ruído no grupo)', async (ctx) => {
  await mandar(ctx.webhook, update('/qualquercoisa', { from: FUNCIONARIO }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0, `não devia responder: ${JSON.stringify(enviadas)}`);
});

teste('texto normal no grupo de vendas continua sem resposta', async (ctx) => {
  // Sem o guard de "/" o fallback responderia a conversa normal do dono.
  await mandar(ctx.webhook, update('bom dia pessoal'), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0, `não devia responder: ${JSON.stringify(enviadas)}`);
});

teste('/versao mostra o commit ao dono e ignora o funcionário', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/versao'));
  assert.ok(resp.text.includes('Versão no ar'), resp.text);
  assert.ok(resp.text.includes('/anular'), resp.text);

  await mandar(ctx.webhook, update('/versao', { from: FUNCIONARIO }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 1, 'funcionário não devia receber resposta');
});

// --- Regressão: o resto do bot não mudou -----------------------------------

teste('regressão: baixa continua indo pra bot_movimentar_estoque', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'baixa', model: 'Ignite 5500',
        flavor: 'Grape Ice', qty: 1, stock_after: 7,
      }],
    },
  };
  const [resp] = await mandar(ctx.webhook, update('-1 Ignite 5500 Grape Ice'));
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.deepStrictEqual(rpc[0].body.p_items, [{ produto: 'Ignite 5500 Grape Ice', qty: -1 }]);
  assert.ok(resp.text.includes('Baixa registrada'), resp.text);
});

// ---------------------------------------------------------------------------
// Dois vendedores: p_meta de quem mandou, /sou, /meuid, /comissao por pessoa
// ---------------------------------------------------------------------------

// Update com from completo (sobrenome e @), que o helper `update` não monta.
function updateDe(text, from, { chat = GRUPO_VENDAS, tipo = 'group' } = {}) {
  const u = update(text, { chat, tipo });
  u.message.from = from;
  return u;
}
const GABRIEL = { id: 777, first_name: 'Gabriel', last_name: 'Souza', username: 'gabs' };
const META_GABRIEL = { user_id: '777', nome: 'Gabriel Souza', username: 'gabs' };
const BAIXA_OK = {
  status: 'ok', direction: 'baixa', model: 'Ignite 5500', flavor: 'Grape Ice', qty: 1, stock_after: 7,
};

teste('baixa manda p_meta de quem deu a baixa (user_id texto) e mostra o vendedor', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [BAIXA_OK], vendedor: 'Gabriel' } };
  const [resp] = await mandar(ctx.webhook, updateDe('-1 Ignite 5500 Grape Ice', GABRIEL));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.body.p_meta.user_id, '777');
  assert.strictEqual(typeof rpc.body.p_meta.user_id, 'string');
  assert.strictEqual(rpc.body.p_meta.nome, 'Gabriel Souza');
  assert.strictEqual(rpc.body.p_meta.username, 'gabs');
  // O que já ia continua indo.
  assert.strictEqual(rpc.body.p_meta.chat_id, GRUPO_VENDAS);
  assert.ok(rpc.body.p_meta.message_id != null);
  assert.ok(resp.text.includes('Baixa registrada'), resp.text);
  assert.ok(resp.text.trim().endsWith('👤 Venda de: Gabriel'), resp.text);
});

teste('baixa com vendedor null avisa para mandar /sou', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [BAIXA_OK], vendedor: null } };
  const [resp] = await mandar(ctx.webhook, updateDe('-1 Ignite 5500 Grape Ice', GABRIEL));
  assert.ok(resp.text.includes('⚠️ Essa venda ficou sem vendedor. Mande /sou SeuNome uma vez para ligar seu Telegram.'), resp.text);
});

teste('entrada (+) não ganha linha de vendedor, mas leva o p_meta', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200, body: { resultados: [{ ...BAIXA_OK, direction: 'entrada', stock_after: 8 }], vendedor: null },
  };
  const [resp] = await mandar(ctx.webhook, updateDe('+1 Ignite 5500 Grape Ice', GABRIEL, { chat: GRUPO_REPOSICAO }));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.deepStrictEqual(
    { user_id: rpc.body.p_meta.user_id, nome: rpc.body.p_meta.nome, username: rpc.body.p_meta.username }, META_GABRIEL);
  assert.ok(!resp.text.includes('vendedor') && !resp.text.includes('Venda de'), resp.text);
});

teste('/meuid responde o id de quem mandou, em qualquer chat', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, updateDe('/meuid', GABRIEL, { chat: -999999 }));
  assert.strictEqual(resp.text, 'Seu ID do Telegram: `777`');
  // Só o registro do nome do grupo (bot_chat_visto) pode ter ido ao banco.
  assert.strictEqual(chamadas.filter(c => c.fn !== 'bot_chat_visto').length, 0);
});

teste('/sou Gabriel liga o Telegram e conta as vendas passadas', async (ctx) => {
  respostas.bot_vincular_vendedor = { status: 200, body: { ok: true, vendedor: 'Gabriel', vendas_atribuidas: 3 } };
  const [resp] = await mandar(ctx.webhook, updateDe('/sou Gabriel', GABRIEL));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_vincular_vendedor');
  assert.strictEqual(rpc.body.p_nome, 'Gabriel');
  assert.deepStrictEqual(rpc.body.p_meta, META_GABRIEL);
  assert.strictEqual(resp.text,
    '✅ Pronto, Gabriel! Suas baixas agora contam para a sua comissão.\n' +
    '(3 vendas que você já tinha registrado foram passadas para você)');
});

teste('/sou sem vendas passadas não fala de vendas', async (ctx) => {
  respostas.bot_vincular_vendedor = { status: 200, body: { ok: true, vendedor: 'Gabriel', vendas_atribuidas: 0 } };
  const [resp] = await mandar(ctx.webhook, updateDe('/sou gabriel', GABRIEL));
  assert.strictEqual(resp.text, '✅ Pronto, Gabriel! Suas baixas agora contam para a sua comissão.');
});

teste('/sou com nome errado mostra o erro e os nomes possíveis', async (ctx) => {
  respostas.bot_vincular_vendedor = {
    status: 200, body: { ok: false, erro: 'Vendedor não encontrado.', nomes: ['Rodrigo', 'Gabriel'] },
  };
  const [resp] = await mandar(ctx.webhook, updateDe('/sou Gabi', GABRIEL));
  assert.ok(resp.text.includes('Vendedor não encontrado.'), resp.text);
  assert.ok(resp.text.includes('• Rodrigo') && resp.text.includes('• Gabriel'), resp.text);
});

teste('/sou sem nome mostra o uso e não chama o banco', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, updateDe('/sou', GABRIEL));
  assert.ok(resp.text.startsWith('Uso:'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_vincular_vendedor').length, 0);
});

const COMISSAO_PESSOAL = {
  ok: true, pessoal: true, vendedor: 'Gabriel', mes: '01/10 → 31/10',
  unidades_mes: 42, unidades_hoje: 6, unidades_varejo: 40, unidades_atacado: 2,
  taxa_atual: 3, comissao: 124, time_unidades_mes: 180, time_unidades_hoje: 15,
  faltam_para_proxima: 20, proxima_taxa: 4, valor_atacado: 2, fecha_hoje: false,
};

teste('/comissao de vendedor ligado: formato pessoal, com p_meta', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: COMISSAO_PESSOAL };
  const [resp] = await mandar(ctx.webhook, updateDe('/comissao', GABRIEL));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_comissao');
  assert.deepStrictEqual(rpc.body.p_meta, META_GABRIEL);
  for (const trecho of [
    'Gabriel, sua comissão', '(01/10 → 31/10)', 'Seus pods no mês: *42* (hoje: 6)',
    'varejo 40 · atacado 2', 'Faixa atual: R$ 3,00 por pod', 'Sua comissão: *R$ 124,00*',
    '👥 Time: 180 pods no mês (hoje: 15)', 'Faltam 20 pods do time para R$ 4,00 por pod',
  ]) assert.ok(resp.text.includes(trecho), `faltou "${trecho}":\n${resp.text}`);
  assert.ok(!resp.text.includes('fecha hoje'), resp.text);
  assert.ok(!/fixo/i.test(resp.text), resp.text);
});

teste('/comissao pessoal: faixa máxima e último dia do mês', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ...COMISSAO_PESSOAL, faltam_para_proxima: null, fecha_hoje: true } };
  const [resp] = await mandar(ctx.webhook, updateDe('/comissao', GABRIEL));
  assert.ok(resp.text.includes('Time na faixa máxima'), resp.text);
  assert.ok(resp.text.includes('📅 O mês fecha hoje'), resp.text);
});

teste('/comissao de Telegram não ligado: formato restrito, só o time', async (ctx) => {
  respostas.bot_comissao = {
    status: 200, body: {
      ok: true, restrito: true, aviso: 'Seu Telegram não está ligado a nenhum vendedor. Mande /sou SeuNome.',
      mes: '01/10 → 31/10', time_unidades_mes: 180, time_unidades_hoje: 15, taxa_atual: 3,
      faltam_para_proxima: 20, proxima_taxa: 4,
    },
  };
  const [resp] = await mandar(ctx.webhook, updateDe('/comissao', { id: 4242, first_name: 'Fulano' }));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_comissao');
  assert.strictEqual(rpc.body.p_meta.user_id, '4242');
  assert.ok(resp.text.includes('não está ligado a nenhum vendedor'), resp.text);
  assert.ok(resp.text.includes('👥 Time: 180 pods no mês (hoje: 15)'), resp.text);
  assert.ok(resp.text.includes('Faixa atual: R$ 3,00 por pod'), resp.text);
  assert.ok(resp.text.includes('Faltam 20 pods do time'), resp.text);
  assert.ok(!resp.text.includes('Sua comissão') && !resp.text.includes('R$ 124'), resp.text);
});

teste('/comissao de sócio: resumo do time e uma linha por vendedor', async (ctx) => {
  respostas.bot_comissao = {
    status: 200, body: {
      ok: true, mes: '01/10 → 31/10', unidades_mes: 185, unidades_hoje: 15, taxa_atual: 3, comissao: 540,
      faltam_para_proxima: 15, proxima_taxa: 4, sem_vendedor_unidades: 5,
      vendedores: [
        { nome: 'Rodrigo', unidades_mes: 140, comissao: 420 },
        { nome: 'Gabriel', unidades_mes: 40, comissao: 120 },
      ],
    },
  };
  // No grupo de VENDAS (lido por todos) sai só o time, sem valor por vendedor.
  const [grupo] = await mandar(ctx.webhook, update('/comissao', { nome: 'Lucas' }));
  assert.ok(!grupo.text.includes('Rodrigo') && !grupo.text.includes('R$ 420,00'), grupo.text);
  assert.ok(grupo.text.includes('R$ 540,00'), grupo.text);
  // No privado, o detalhe por vendedor.
  const [resp] = await mandar(ctx.webhook, update('/comissao', { nome: 'Lucas', chat: DONO, tipo: 'private' }));
  assert.ok(resp.text.includes('Pods no mês: *185*'), resp.text);
  assert.ok(resp.text.includes('Comissão total: *R$ 540,00*'), resp.text);
  assert.ok(resp.text.includes('• Rodrigo: 140 pods · R$ 420,00'), resp.text);
  assert.ok(resp.text.includes('• Gabriel: 40 pods · R$ 120,00'), resp.text);
  assert.ok(resp.text.includes('⚠️ 5 pods sem vendedor (definir no sistema)'), resp.text);
});

teste('/anular 2 Gabriel manda o vendedor no p_meta e mostra quem recebeu', async (ctx) => {
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: true, unidades_anuladas: 2, vendedor: 'Gabriel' } };
  const [resp] = await mandar(ctx.webhook, update('/anular 2 Gabriel', { nome: 'Lucas' }));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_anular_comissao_autor');
  assert.deepStrictEqual(rpc.body.p_meta, { user_id: String(DONO), nome: 'Lucas', username: null, vendedor: 'Gabriel' });
  assert.strictEqual(resp.text, '✂️ 2 unidade(s) descontada(s) da comissão de Gabriel. (por Lucas)');
});

teste('/anular com nome de outro, por quem não é sócio: diz para quem foi', async (ctx) => {
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: true, unidades_anuladas: 1, vendedor: 'Gabriel Souza' } };
  const [resp] = await mandar(ctx.webhook, updateDe('/anular 1 Rodrigo', GABRIEL));
  assert.ok(resp.text.startsWith('✂️ 1 unidade(s) descontada(s) da comissão de Gabriel Souza.'), resp.text);
  assert.ok(resp.text.includes('Só sócio lança no nome de outro'), resp.text);
});

teste('/adicionar 3 Rodrigo pelo dono manda o vendedor e o extrato vem com p_meta', async (ctx) => {
  respostas.bot_adicionar_comissao = { status: 200, body: { ok: true, unidades_adicionadas: 3, vendedor: 'Rodrigo' } };
  respostas.bot_comissao = { status: 200, body: COMISSAO_BASE };
  const [resp] = await mandar(ctx.webhook, update('/adicionar 3 Rodrigo', { nome: 'Lucas' }));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_adicionar_comissao');
  assert.strictEqual(rpc.body.p_meta.vendedor, 'Rodrigo');
  const [com] = chamadas.filter(c => c.fn === 'bot_comissao');
  assert.strictEqual(com.body.p_meta.user_id, String(DONO));
  assert.ok(resp.text.includes('adicionada(s) à comissão de Rodrigo. (por Lucas)'), resp.text);
});

teste('p_meta.user_id vai como TEXTO nas 4 RPCs de comissão/estoque', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [BAIXA_OK], vendedor: 'Lucas' } };
  respostas.bot_comissao = { status: 200, body: COMISSAO_BASE };
  respostas.bot_anular_comissao_autor = { status: 200, body: { ok: true, unidades_anuladas: 1 } };
  respostas.bot_adicionar_comissao = { status: 200, body: { ok: true, unidades_adicionadas: 1 } };
  for (const t of ['-1 Ignite 5500 Grape Ice', '/comissao', '/anular 1', '/adicionar 1']) {
    await mandar(ctx.webhook, update(t, { nome: 'Lucas' }));
  }
  for (const fn of ['bot_movimentar_estoque', 'bot_comissao', 'bot_anular_comissao_autor', 'bot_adicionar_comissao']) {
    const cs = chamadas.filter(c => c.fn === fn);
    assert.ok(cs.length > 0, `não chamou ${fn}`);
    for (const c of cs) {
      assert.strictEqual(c.body.p_meta && c.body.p_meta.user_id, String(DONO), `${fn} sem user_id texto`);
      assert.strictEqual(typeof c.body.p_meta.user_id, 'string', fn);
    }
  }
});

teste('relatório diário segue sem p_meta (resumo do time, formato antigo)', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: COMISSAO_BASE };
  await ctx.mod.enviarResumoVendas('2026-10-10');
  const [rpc] = chamadas.filter(c => c.fn === 'bot_comissao');
  assert.strictEqual(rpc.body.p_meta, undefined);
  assert.ok(enviadas.some(m => (m.text || '').includes('Acumulado: *39* produtos')));
});

teste('regressão: /comissao não passa por bot_anular_comissao', async (ctx) => {
  respostas.bot_comissao = {
    status: 200,
    body: {
      ok: true, mes: '20/07 → 19/08', unidades_hoje: 4, unidades_mes: 120,
      taxa_atual: 1.5, comissao: 180, faltam_para_proxima: 30, proxima_taxa: 2,
    },
  };
  const [resp] = await mandar(ctx.webhook, update('/comissao'));
  assert.ok(resp.text.includes('Acumulado: *120* produtos'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_anular_comissao').length, 0);
});

// --- Despesas particulares do Rod ("+25 ENTREGA ROD") ----------------------

teste('"+25 ENTREGA ROD" vira despesa e responde com o acumulado do ciclo', async (ctx) => {
  respostas.bot_despesa_rod_registrar = {
    status: 200,
    body: { ok: true, id: 7, valor: 25, descricao: 'ENTREGA', total_ciclo: 143, ciclo: '21/08 → 20/09' },
  };
  const [resp] = await mandar(ctx.webhook, update('+25 ENTREGA ROD', { chat: GRUPO_REPOSICAO }));

  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc.length, 1, 'deveria registrar a despesa');
  assert.strictEqual(rpc[0].body.p_valor, 25);
  assert.strictEqual(rpc[0].body.p_descricao, 'ENTREGA');
  assert.strictEqual(rpc[0].body.p_tipo, 'despesa');
  assert.strictEqual(resp.text, '📝 Anotado: R$ 25 ENTREGA — total do ciclo: R$ 143');

  // O ponto da tarefa: despesa NUNCA pode cair no fluxo de estoque.
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('despesa com centavos e ROD minúsculo também é aceita', async (ctx) => {
  respostas.bot_despesa_rod_registrar = {
    status: 200, body: { ok: true, valor: 18.5, total_ciclo: 161.5 },
  };
  const [resp] = await mandar(ctx.webhook, update('+18,50 Uber rod', { chat: GRUPO_REPOSICAO }));
  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc[0].body.p_valor, 18.5);
  assert.strictEqual(rpc[0].body.p_descricao, 'Uber');
  assert.strictEqual(resp.text, '📝 Anotado: R$ 18,50 Uber — total do ciclo: R$ 161,50');
});

teste('COLISÃO: "+2 ignite 50000 grape" continua indo pro estoque', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'entrada', model: 'Ignite 50000 (V500)',
        flavor: 'Grape', qty: 2, stock_after: 20,
      }],
    },
  };
  const [resp] = await mandar(ctx.webhook, update('+2 ignite 50000 grape', { chat: GRUPO_REPOSICAO }));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0,
    'não podia ter virado despesa');
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.deepStrictEqual(rpc[0].body.p_items, [{ produto: 'ignite 50000 grape', qty: 2 }]);
  assert.ok(resp.text.includes('Entrada registrada'), resp.text);
});

teste('despesa no grupo de VENDAS não leva bronca de "grupo errado"', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, valor: 30, total_ciclo: 30 } };
  const respostasBot = await mandar(ctx.webhook, update('+30 ENTREGA ROD'));
  const textos = respostasBot.map(r => r.text).join('\n');
  assert.ok(textos.includes('Anotado'), textos);
  assert.ok(!textos.includes('grupo de reposição'), `não devia reclamar de grupo: ${textos}`);
});

teste('"+25 ROD" (sem descrição) mostra o uso e não chama RPC nenhuma', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('+25 ROD', { chat: GRUPO_REPOSICAO }));
  assert.ok(resp.text.includes('Uso: `+25 ENTREGA`'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('falha da RPC de despesa não some em silêncio', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 500, body: { message: 'boom' } };
  const [resp] = await mandar(ctx.webhook, update('+25 ENTREGA ROD', { chat: GRUPO_REPOSICAO }));
  assert.ok(resp.text.includes('Não consegui anotar'), resp.text);
  assert.ok(!resp.text.includes('boom'), 'não deve vazar o erro cru');
});

teste('mensagem mista: despesa e reposição na mesma mensagem seguem rotas diferentes', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, valor: 25, total_ciclo: 25 } };
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'entrada', model: 'Ignite 8000 (V80)',
        flavor: 'Cactus', qty: 3, stock_after: 8,
      }],
    },
  };
  await mandar(ctx.webhook, update('+25 ENTREGA ROD\n+3 ignite 8000 cactus', { chat: GRUPO_REPOSICAO }));

  const despesa = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  const estoque = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(despesa.length, 1);
  assert.strictEqual(estoque.length, 1);
  assert.deepStrictEqual(estoque[0].body.p_items, [{ produto: 'ignite 8000 cactus', qty: 3 }]);
});

teste('/despesas lista os lançamentos do ciclo', async (ctx) => {
  respostas.bot_despesas_rod = {
    status: 200,
    body: {
      ok: true, ciclo: '21/08 → 20/09', total: 43,
      itens: [
        { valor: 25, descricao: 'ENTREGA', data: '21/08' },
        { valor: 18, descricao: 'UBER', data: '22/08' },
      ],
    },
  };
  const [resp] = await mandar(ctx.webhook, update('/despesas'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesas_rod')[0].body.p_tipo, 'despesa');
  assert.ok(resp.text.includes('21/08 → 20/09'), resp.text);
  assert.ok(resp.text.includes('R$ 25 ENTREGA'), resp.text);
  assert.ok(resp.text.includes('Total do ciclo: R$ 43'), resp.text);
});

// --- AJUSTE 1: despesa SEM o sufixo ROD, por lista de palavras -------------

teste('"+25 ENTREGA" (sem ROD) vira despesa', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, valor: 25, total_ciclo: 25 } };
  const [resp] = await mandar(ctx.webhook, update('+25 ENTREGA', { chat: GRUPO_REPOSICAO }));

  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc.length, 1, 'deveria ter virado despesa');
  assert.strictEqual(rpc[0].body.p_valor, 25);
  assert.strictEqual(rpc[0].body.p_descricao, 'ENTREGA');
  assert.strictEqual(rpc[0].body.p_tipo, 'despesa');
  assert.strictEqual(resp.text, '📝 Anotado: R$ 25 ENTREGA — total do ciclo: R$ 25');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('"+18 uber centro" guarda o complemento livre na descrição', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, valor: 18, total_ciclo: 43 } };
  await mandar(ctx.webhook, update('+18 uber centro', { chat: GRUPO_REPOSICAO }));
  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc[0].body.p_valor, 18);
  assert.strictEqual(rpc[0].body.p_descricao, 'uber centro');
});

// O ponto mais importante do ajuste: typo de PRODUTO não pode virar despesa.
teste('produto com typo continua "não encontrado" — NUNCA vira despesa', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: { resultados: [{ status: 'nao_encontrado', input: 'ignitee 50000 grape' }] },
  };
  const [resp] = await mandar(ctx.webhook, update('+2 ignitee 50000 grape', { chat: GRUPO_REPOSICAO }));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0,
    'typo de produto não podia virar despesa silenciosa');
  assert.ok(resp.text.includes('Produto não encontrado'), resp.text);
});

teste('"+25 XYZ" (palavra fora da lista) vai pro estoque, não pra despesa', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: { resultados: [{ status: 'nao_encontrado', input: 'XYZ' }] },
  };
  const [resp] = await mandar(ctx.webhook, update('+25 XYZ', { chat: GRUPO_REPOSICAO }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0);
  assert.ok(resp.text.includes('Produto não encontrado'), resp.text);
});

// --- +DESCONTO ---------------------------------------------------------------

teste('"+DESCONTO 20 cliente levou 5" vai para a última baixa de quem mandou', async (ctx) => {
  respostas.bot_desconto_registrar = {
    status: 200, body: { ok: true, hora: '14h05', descricao: 'Ignite V400 Ice Menthol x2', desconto: 20, a_receber: 320 },
  };
  const [resp] = await mandar(ctx.webhook, update('+DESCONTO 20 cliente levou 5'));
  const rpc = chamadas.filter(c => c.fn === 'bot_desconto_registrar');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_valor, 20);
  assert.strictEqual(rpc[0].body.p_motivo, 'cliente levou 5');
  assert.ok(rpc[0].body.p_meta.user_id, 'precisa saber quem mandou');
  assert.ok(resp.text.startsWith('🏷️ Desconto de R$ 20 anotado na venda das 14h05'), resp.text);
  assert.ok(resp.text.includes('A receber: R$ 320'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0, 'desconto não é reposição');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0, 'desconto não é despesa');
  assert.ok(!enviadas.some(e => e.text.includes('Reposição é no grupo de reposição')));
});

teste('"+20 DESCONTO" também vale; sem venda recente o bot avisa', async (ctx) => {
  respostas.bot_desconto_registrar = { status: 200, body: { ok: false, erro: 'sem_baixa' } };
  const [resp] = await mandar(ctx.webhook, update('+20,50 desconto'));
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_desconto_registrar').body.p_valor, 20.5);
  assert.ok(resp.text.includes('Não achei venda sua'), resp.text);
});

teste('"+DESCONTO" sem valor explica o uso e não grava nada', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('+DESCONTO cliente amigo'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_desconto_registrar').length, 0);
  assert.ok(resp.text.includes('+DESCONTO 20'), resp.text);
});

teste('cobrança: marca o vendedor no grupo da venda, uma mensagem por venda', async (ctx) => {
  respostas.bot_cobrancas_pendentes = { status: 200, body: { ok: true, itens: [
    { chat: '-4938589018', hora: '14h05', vendedor: 'Rodrigo', telegram_user_id: '5370689351',
      descricao: 'Ignite V400 Ice Menthol x2', valor: 340, falta: 340, status: 'sem' },
  ] } };
  await ctx.mod.enviarCobrancas();
  assert.strictEqual(enviadas.length, 1);
  assert.strictEqual(String(enviadas[0].chat_id), '-4938589018');
  assert.strictEqual(enviadas[0].text,
    '[@Rodrigo](tg://user?id=5370689351), a venda das 14h05 (Ignite V400 Ice Menthol x2, R$ 340) ainda está sem pagamento. Manda o comprovante, o +DINHEIRO ou o +DESCONTO.');
  respostas.bot_cobrancas_pendentes = { status: 200, body: { ok: true, itens: [] } };
  await ctx.mod.enviarCobrancas();
  assert.strictEqual(enviadas.length, 1, 'nada novo, nada enviado');
  assert.strictEqual(ctx.mod.CRON_COBRANCA, '*/5 0-3,10-23 * * *');
});

teste('às 3h a lista do que ficou sem pagamento vai só pro grupo de faturamento', async (ctx) => {
  configComFaturamento();
  respostas.bot_sem_pagamento_dia = { status: 200, body: { ok: true, total_falta: 81, itens: [
    { hora: '10h50', vendedor: 'Gabriel', descricao: 'Ignite V400 Mix x1', valor: 350, pago: 269, falta: 81 },
  ] } };
  await ctx.mod.enviarSemPagamentoDia('2026-11-13');
  assert.strictEqual(enviadas.length, 1);
  assert.strictEqual(String(enviadas[0].chat_id), String(GRUPO_FATURAMENTO));
  assert.ok(enviadas[0].text.startsWith('🔴 *Ficou sem pagamento · 13/11*'), enviadas[0].text);
  assert.ok(enviadas[0].text.includes('falta R$ 81,00'), enviadas[0].text);
  assert.ok(!enviadas.some(e => String(e.chat_id) === String(GRUPO_VENDAS)));
});

// --- ESTORNO: mesmo formato no negativo ------------------------------------

teste('"-50 DINHEIRO" estorna dinheiro em mãos (mesma RPC, valor negativo)', async (ctx) => {
  respostas.bot_despesa_rod_registrar = {
    status: 200, body: { ok: true, tipo: 'dinheiro', estorno: true, valor: -50, total_ciclo: 80 },
  };
  const [resp] = await mandar(ctx.webhook, update('-50 DINHEIRO'));

  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_valor, -50, 'o valor tem que ir NEGATIVO pra RPC');
  assert.strictEqual(rpc[0].body.p_tipo, 'dinheiro');
  assert.strictEqual(resp.text, '↩️ Estornado: R$ 50 de DINHEIRO — total em mãos no ciclo: R$ 80');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0,
    'estorno não podia virar baixa de estoque');
});

teste('"-25 ENTREGA erro de digitação" estorna despesa com o motivo junto', async (ctx) => {
  respostas.bot_despesa_rod_registrar = {
    status: 200, body: { ok: true, tipo: 'despesa', estorno: true, valor: -25, total_ciclo: 0 },
  };
  const [resp] = await mandar(ctx.webhook, update('-25 ENTREGA erro de digitação'));

  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc[0].body.p_valor, -25);
  assert.strictEqual(rpc[0].body.p_descricao, 'ENTREGA erro de digitação');
  assert.strictEqual(rpc[0].body.p_tipo, 'despesa');
  assert.ok(resp.text.startsWith('↩️ Estornado: R$ 25 de ENTREGA erro de digitação'), resp.text);
  assert.ok(resp.text.includes('total do ciclo: R$ 0'), resp.text);
});

// O risco do ajuste: "-" é o comando de VENDA. Uma linha de venda engolida
// como estorno seria um produto que sai do estoque sem sair de verdade.
teste('ESTORNO x VENDA: "-2 ignite 50000 grape" continua baixando estoque', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'baixa', model: 'Ignite 50000 (V500)',
        flavor: 'Grape', qty: 2, stock_after: 18,
      }],
    },
  };
  const [resp] = await mandar(ctx.webhook, update('-2 ignite 50000 grape'));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0,
    'venda não podia virar estorno');
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.deepStrictEqual(rpc[0].body.p_items, [{ produto: 'ignite 50000 grape', qty: -2 }]);
  assert.ok(resp.text.includes('Baixa registrada'), resp.text);
});

teste('ESTORNO x VENDA: produto com typo continua "não encontrado", não estorno', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: { resultados: [{ status: 'nao_encontrado', input: 'igniti 50000 grape' }] },
  };
  const [resp] = await mandar(ctx.webhook, update('-2 igniti 50000 grape'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0);
  assert.ok(resp.text.includes('Produto não encontrado'), resp.text);
});

teste('+ e - convivem na mesma mensagem, cada um na sua rota', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, valor: 0, total_ciclo: 0 } };
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'baixa', model: 'Ignite 5500',
        flavor: 'Grape Ice', qty: 1, stock_after: 6,
      }],
    },
  };
  await mandar(ctx.webhook, update('+100 DINHEIRO\n-50 DINHEIRO\n-1 Ignite 5500 Grape Ice'));
  await new Promise(r => setTimeout(r, 150));

  const reg = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(reg.length, 2, 'os dois lançamentos de dinheiro deviam ter ido pra RPC');
  assert.strictEqual(reg[0].body.p_valor, 100);
  assert.strictEqual(reg[1].body.p_valor, -50);

  const estoque = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(estoque.length, 1);
  assert.deepStrictEqual(estoque[0].body.p_items, [{ produto: 'Ignite 5500 Grape Ice', qty: -1 }]);
});

// Se o Run que devolve 'estorno' ainda não estiver aplicado, o sinal que o bot
// mandou decide — não pode responder "Anotado" pra um estorno.
teste('estorno sem o campo estorno na resposta cai no sinal enviado', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, total_ciclo: 80 } };
  const [resp] = await mandar(ctx.webhook, update('-50 DINHEIRO'));
  assert.ok(resp.text.startsWith('↩️ Estornado'), resp.text);
});

teste('valor zero não vira lançamento nem estorno', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: { resultados: [{ status: 'nao_encontrado', input: 'DINHEIRO' }] },
  };
  const [resp] = await mandar(ctx.webhook, update('-0 DINHEIRO'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0,
    'zero não podia ir pra RPC');
  assert.ok(resp.text.includes('Não entendi') || resp.text.includes('não encontrado'), resp.text);
});

// --- AJUSTE 3: dinheiro em mãos -------------------------------------------

teste('"+100 DINHEIRO" é categoria própria (não despesa) e responde o total em mãos', async (ctx) => {
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, valor: 100, total_ciclo: 130 } };
  const [resp] = await mandar(ctx.webhook, update('+100 DINHEIRO'));

  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_valor, 100);
  assert.strictEqual(rpc[0].body.p_tipo, 'dinheiro', 'DINHEIRO não pode ser gravado como despesa');
  assert.strictEqual(resp.text, '💵 Anotado: R$ 100 em DINHEIRO — total em mãos no ciclo: R$ 130');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('/dinheiro lista só o ciclo de dinheiro em mãos', async (ctx) => {
  respostas.bot_despesas_rod = {
    status: 200,
    body: {
      ok: true, tipo: 'dinheiro', ciclo: '21/08 → 20/09', total: 130,
      itens: [{ valor: 30, descricao: 'DINHEIRO', data: '21/08' },
              { valor: 100, descricao: 'DINHEIRO', data: '22/08' }],
    },
  };
  const [resp] = await mandar(ctx.webhook, update('/dinheiro'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesas_rod')[0].body.p_tipo, 'dinheiro');
  assert.ok(resp.text.includes('Dinheiro em mãos'), resp.text);
  assert.ok(resp.text.includes('21/08 → 20/09'), resp.text);
  assert.ok(resp.text.includes('R$ 100'), resp.text);
  assert.ok(resp.text.includes('Total em mãos no ciclo: R$ 130'), resp.text);
});

// Resposta de sócio (com p_meta): traz `vendedores`. Rod 300 + despesas 143
// = 443 a pagar; dinheiro 500 -> Rod repassa 57.
const COMISSAO_SOCIO = {
  ok: true, mes: '01/10 → 31/10', fecha_hoje: false, unidades_mes: 180, unidades_hoje: 4,
  taxa_atual: 2.5, comissao: 450, faltam_para_proxima: 20, proxima_taxa: 3, sem_vendedor_unidades: 0,
  vendedores: [
    { nome: 'Rodrigo', unidades_mes: 120, comissao: 300 },
    { nome: 'Gabriel', unidades_mes: 60, comissao: 150 },
  ],
};
function despesasRod() {
  respostas.bot_despesas_rod = (body) => body.p_tipo === 'dinheiro'
    ? { status: 200, body: { ok: true, total: 500, itens: [{ valor: 500, descricao: 'DINHEIRO', data: '05/10' }] } }
    : { status: 200, body: { ok: true, total: 143, itens: [
      { valor: 25, descricao: 'ENTREGA centro', data: '02/10' },
      { valor: 100, descricao: 'ENTREGA', data: '03/10' },
      { valor: 18, descricao: 'UBER', data: '04/10' },
    ] } };
}
// Nenhuma mensagem do bot mostra salário fixo: ele vive só na tela Equipe.
function semFixo(t) {
  assert.ok(!/Fixo:|Fixo proporcional|3\.200/.test(t), `apareceu fixo: ${t}`);
}

teste('/geral de sócio: time, uma linha por vendedor e o acerto do Rod sem fixo', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: COMISSAO_SOCIO };
  despesasRod();
  const [resp] = await mandar(ctx.webhook, updateFat('/geral', { nome: 'Lucas' }));
  const [rpc] = chamadas.filter(c => c.fn === 'bot_comissao');
  assert.strictEqual(rpc.body.p_meta.user_id, String(DONO));
  const t = resp.text;
  assert.ok(t.includes('Geral — 01/10 → 31/10'), t);
  assert.ok(t.includes('Unidades: *180*'), t);
  assert.ok(t.includes('Comissão do time: *R$ 450,00*'), t);
  assert.ok(t.includes('• Rodrigo: 120 pods · R$ 300,00'), t);
  assert.ok(t.includes('• Gabriel: 60 pods · R$ 150,00'), t);
  assert.ok(t.includes('🛵 Entregas/despesas Rod: R$ 143,00'), t);
  assert.ok(t.includes('A pagar ao Rod: R$ 443,00'), t);
  assert.ok(t.includes('💵 Dinheiro em mãos (Rod): R$ 500,00'), t);
  assert.ok(t.includes('Rod repassa R$ 57,00'), t);
  assert.ok(t.includes('📌 Fixo e folha: ver no sistema, tela Equipe'), t);
  semFixo(t);
});

teste('/geral de quem não é sócio: recusa e não mostra número nenhum', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ok: true, pessoal: true, vendedor: 'Gabriel', comissao: 150 } };
  despesasRod();
  const [resp] = await mandar(ctx.webhook, updateFat('/geral', { from: FUNCIONARIO, nome: 'Gabriel' }));
  assert.strictEqual(resp.text, 'Esse comando é só para os sócios.');
});

teste('/geral sem o Rodrigo na lista não inventa o acerto', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ...COMISSAO_SOCIO, vendedores: [{ nome: 'Gabriel', unidades_mes: 60, comissao: 150 }] } };
  despesasRod();
  const [resp] = await mandar(ctx.webhook, updateFat('/geral'));
  assert.ok(resp.text.includes('Não achei o Rodrigo'), resp.text);
  assert.ok(!resp.text.includes('A pagar') && !resp.text.includes('Acerto'), resp.text);
});

teste('/geral com sinal invertido diz que a loja paga o Rod', async (ctx) => {
  assert.ok(ctx.mod.linhaAcerto(100, 443).includes('Loja paga R$ 343,00 ao Rod'),
    ctx.mod.linhaAcerto(100, 443));
  assert.ok(ctx.mod.linhaAcerto(443, 443).includes('zerado'), ctx.mod.linhaAcerto(443, 443));
});

teste('/geral avisa qual fonte falhou em vez de inventar o acerto', async (ctx) => {
  respostas.bot_comissao = { status: 500, body: { message: 'boom' } };
  respostas.bot_despesas_rod = { status: 200, body: { ok: true, total: 10, itens: [] } };
  const [resp] = await mandar(ctx.webhook, updateFat('/geral'));
  assert.ok(resp.text.includes('Erro ao consultar comissão'), resp.text);
  assert.ok(!resp.text.includes('Rod repassa'), 'sem comissão não pode anunciar acerto');
});

// --- Lista de palavras vem do banco (palavra nova = update no config) ------
// Deixado por último de propósito: é o único teste que popula o cache de
// palavras do módulo (TTL ~1 min), e um cache quente mudaria os testes acima.

teste('palavra nova no bot_despesa_palavras funciona sem deploy', async (ctx) => {
  respostas.bot_config = {
    status: 200,
    body: { ok: true, key: 'bot_despesa_palavras', valor: 'ENTREGA,UBER,GASOLINA,ALMOÇO' },
  };
  respostas.bot_despesa_rod_registrar = { status: 200, body: { ok: true, valor: 15, total_ciclo: 15 } };

  const [resp] = await mandar(ctx.webhook, update('+15 ALMOÇO', { chat: GRUPO_REPOSICAO }));

  // Agora o webhook consulta mais de uma chave (grupo de pedidos, palavras):
  // procurar a chave certa em vez de assumir a ordem das chamadas.
  const cfg = chamadas.filter(c => c.fn === 'bot_config' && c.body.p_key === 'bot_despesa_palavras');
  assert.ok(cfg.length >= 1, 'deveria consultar a lista no banco');
  const rpc = chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar');
  assert.strictEqual(rpc.length, 1, 'ALMOÇO deveria ter virado despesa');
  assert.strictEqual(rpc[0].body.p_descricao, 'ALMOÇO');
  assert.ok(resp.text.includes('Anotado: R$ 15 ALMOÇO'), resp.text);
});

// --- Fechamento: só o time no grupo; detalhe e acerto só pra sócio --------

teste('fechamento de sócio: vendedores, despesas, dinheiro e acerto sem fixo', async (ctx) => {
  const texto = ctx.mod.montarFechamentoSocio(COMISSAO_SOCIO, { ok: true, total: 143 }, { ok: true, total: 500 });
  assert.ok(texto.includes('FECHAMENTO DO PERÍODO 01/10 → 31/10'), texto);
  assert.ok(texto.includes('💰 Comissão do time: *R$ 450,00*'), texto);
  assert.ok(texto.includes('• Rodrigo: 120 pods · R$ 300,00'), texto);
  assert.ok(texto.includes('A pagar ao Rod: R$ 443,00'), texto);
  assert.ok(texto.includes('Rod repassa R$ 57,00'), texto);
  assert.ok(texto.includes('Fixo e folha: ver no sistema, tela Equipe'), texto);
  semFixo(texto);
});

teste('fechamento avisa quando não conseguiu somar as despesas (não paga a menos calado)', async (ctx) => {
  const texto = ctx.mod.montarFechamentoSocio(COMISSAO_SOCIO, null, { ok: true, total: 500 });
  assert.ok(texto.includes('Não consegui somar as entregas'), texto);
  assert.ok(!texto.includes('A pagar'), 'sem despesas confiáveis não pode anunciar total');
  assert.ok(!texto.includes('Acerto'), 'sem o total a pagar não dá pra fechar o acerto');
});

teste('fechamento avisa quando não conseguiu somar o dinheiro em mãos', async (ctx) => {
  const texto = ctx.mod.montarFechamentoSocio(COMISSAO_SOCIO, { ok: true, total: 143 }, null);
  assert.ok(texto.includes('A pagar ao Rod: R$ 443,00'), texto);
  assert.ok(texto.includes('Não consegui somar o dinheiro'), texto);
  assert.ok(!texto.includes('Acerto'), texto);
});

teste('fechamento automático: só o resumo do time, sem vendedor, despesas nem fixo', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: {
    ok: true, mes: '21/09 → 30/09', fecha_hoje: true, unidades_mes: 80, unidades_hoje: 3, taxa_atual: 2, comissao: 160,
  } };
  despesasRod();
  const texto = await ctx.mod.textoComissaoRelatorio('2026-09-30');
  assert.ok(texto.startsWith('🔒 *FECHAMENTO DO PERÍODO 21/09 → 30/09*'), texto);
  assert.ok(texto.includes('Total: *80* produtos'), texto);
  assert.ok(texto.includes('Faixa final: R$ 2,00/produto'), texto);
  assert.ok(texto.includes('Comissão do time: *R$ 160,00*'), texto);
  assert.ok(!/Rod|Acerto|Dinheiro|despesas|•/.test(texto), texto);
  semFixo(texto);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesas_rod').length, 0);
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_comissao').body.p_meta, undefined);
});

teste('dia 20 de outubro sem fecha_hoje não fecha nada', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: {
    ok: true, mes: '01/10 → 31/10', fecha_hoje: false, unidades_mes: 50, unidades_hoje: 2, taxa_atual: 2, comissao: 100,
    faltam_para_proxima: 10, proxima_taxa: 2.5,
  } };
  const texto = await ctx.mod.textoComissaoRelatorio();
  assert.ok(!texto.includes('FECHAMENTO'), texto);
  assert.ok(texto.startsWith('📊 *Comissão — 01/10 → 31/10*'), texto);
});

teste('/fechamento de sócio: PARCIAL com vendedores, despesas por tipo e acerto sem fixo', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: COMISSAO_SOCIO };
  despesasRod();
  const [resp] = await mandar(ctx.webhook, updateFat('/fechamento'));
  const t = resp.text;
  const [rpc] = chamadas.filter(c => c.fn === 'bot_comissao');
  assert.strictEqual(rpc.body.p_meta.user_id, String(DONO));
  assert.ok(t.startsWith('⏳ *FECHAMENTO PARCIAL — 01/10 → 31/10*'), t);
  assert.ok(/📅 Dia \d+ de 31 do ciclo/.test(t), t);
  assert.ok(t.includes('Pods até agora: *180*'), t);
  assert.ok(t.includes('Faixa atual: R$ 2,50/produto'), t);
  assert.ok(t.includes('• Gabriel: 60 pods · R$ 150,00'), t);
  assert.ok(t.includes('🛵 Entregas/despesas Rod: R$ 143,00'), t);
  assert.ok(t.includes('• ENTREGA: R$ 125,00'), t);
  assert.ok(t.includes('• UBER: R$ 18,00'), t);
  assert.ok(t.includes('A pagar ao Rod até agora: R$ 443,00'), t);
  assert.ok(t.includes('Rod repassa R$ 57,00'), t);
  assert.ok(t.includes('Fixo e folha: ver no sistema, tela Equipe'), t);
  semFixo(t);
  assert.ok(!t.includes('🔒'), 'parcial não pode parecer fechamento');
});

teste('/fechamento de quem não é sócio é recusado', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ok: true, restrito: true, aviso: 'x' } };
  const [resp] = await mandar(ctx.webhook, updateFat('/fechamento', { from: FUNCIONARIO }));
  assert.strictEqual(resp.text, 'Esse comando é só para os sócios.');
});

teste('/fechamento é ignorado fora dos grupos atendidos (como o /geral)', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: COMISSAO_SOCIO };
  await mandar(ctx.webhook, update('/fechamento', { chat: -999999 }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0);
});

// --- /refazerfechamento (correção do corte 19 → 20) ------------------------

teste('/refazerfechamento: grupo recebe só o time; o sócio recebe o detalhe', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ...COMISSAO_SOCIO, mes: '20/07 → 20/08', fecha_hoje: true } };
  despesasRod();

  await mandar(ctx.webhook, update('/refazerfechamento 20/08/2026', { chat: DONO, tipo: 'private' }));
  await new Promise(r => setTimeout(r, 200));

  const rpc = chamadas.filter(c => c.fn === 'bot_comissao');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_mes, '2026-08-20', 'data de corte errada');
  assert.strictEqual(rpc[0].body.p_meta.user_id, String(DONO));
  // p_ref é timestamptz: meio-dia de SP, pra não cair no dia anterior em UTC.
  for (const c of chamadas.filter(x => x.fn === 'bot_despesas_rod')) {
    assert.strictEqual(c.body.p_ref, '2026-08-20T12:00:00-03:00');
  }

  const noGrupo = enviadas.find(e => String(e.chat_id) === String(GRUPO_VENDAS));
  assert.ok(noGrupo, `nada foi pro grupo: ${JSON.stringify(enviadas)}`);
  assert.ok(noGrupo.text.includes('FECHAMENTO CORRIGIDO — 20/07 → 20/08'), noGrupo.text);
  assert.ok(noGrupo.text.includes('Novo corte: fim do dia 20/08 (2h59 da madrugada seguinte)'), noGrupo.text);
  assert.ok(noGrupo.text.includes('Substitui o fechamento anterior'), noGrupo.text);
  assert.ok(noGrupo.text.includes('*180* produtos'), noGrupo.text);
  assert.ok(!/Rodrigo|Gabriel|Acerto|A pagar/.test(noGrupo.text), noGrupo.text);
  semFixo(noGrupo.text);

  const noPrivado = enviadas.find(e => String(e.chat_id) === String(DONO));
  assert.ok(noPrivado && noPrivado.text.includes('publicada no grupo'), 'faltou confirmar pro dono');
  assert.ok(noPrivado.text.includes('• Rodrigo: 120 pods · R$ 300,00'), noPrivado.text);
  assert.ok(noPrivado.text.includes('Rod repassa R$ 57,00'), noPrivado.text);
  semFixo(noPrivado.text);
});

teste('/refazerfechamento mandado no próprio grupo de vendas não expõe o detalhe', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ...COMISSAO_SOCIO, fecha_hoje: true } };
  despesasRod();
  await mandar(ctx.webhook, update('/refazerfechamento 31/10/2026'));
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(enviadas.length, 1, JSON.stringify(enviadas));
  assert.ok(!/Rodrigo|Gabriel|Acerto/.test(enviadas[0].text), enviadas[0].text);
});

teste('/refazerfechamento de quem não é sócio é recusado e nada vai pro grupo', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ok: true, pessoal: true, vendedor: 'Rodrigo' } };
  const [resp] = await mandar(ctx.webhook, update('/refazerfechamento 20/08', { from: FUNCIONARIO }));
  assert.strictEqual(resp.text, 'Esse comando é só para os sócios.');
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(enviadas.length, 1);
});

teste('/refazerfechamento sem data (ou com data inválida) mostra o uso', async (ctx) => {
  for (const texto of ['/refazerfechamento', '/refazerfechamento ontem', '/refazerfechamento 32/13']) {
    const [resp] = await mandar(ctx.webhook, update(texto));
    assert.ok(resp.text.includes('Uso: /refazerfechamento'), `para ${texto}: ${resp.text}`);
  }
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comissao').length, 0);
});

// --- /adicionar N (oposto do /anular, só o dono) ---------------------------

const COMISSAO_BASE = {
  ok: true, mes: '21/08 → 20/09', unidades_hoje: 0, unidades_mes: 39,
  taxa_atual: 2.5, comissao: 97.5, faltam_para_proxima: 762, proxima_taxa: 2.65,
};

teste('/adicionar 3 pelo dono chama a RPC com autor e mostra o extrato', async (ctx) => {
  respostas.bot_adicionar_comissao = { status: 200, body: { ok: true, unidades_adicionadas: 3 } };
  respostas.bot_comissao = { status: 200, body: { ...COMISSAO_BASE, unidades_mes: 42, comissao: 105 } };

  const [resp] = await mandar(ctx.webhook, update('/adicionar 3', { nome: 'Lucas' }));

  const rpc = chamadas.filter(c => c.fn === 'bot_adicionar_comissao');
  assert.strictEqual(rpc.length, 1, 'deveria chamar bot_adicionar_comissao uma vez');
  assert.strictEqual(rpc[0].body.p_unidades, 3);
  assert.strictEqual(rpc[0].body.p_token, 'token-de-teste');
  assert.deepStrictEqual(rpc[0].body.p_meta, { user_id: String(DONO), nome: 'Lucas', username: null });

  assert.ok(resp.text.includes('➕ 3 unidade(s) adicionada(s) à comissão. (por Lucas)'), resp.text);
  assert.ok(resp.text.includes('Acumulado: *42* produtos'), resp.text);
});

teste('/adicionar pelo Rodrigo é recusado e não chega na RPC', async (ctx) => {
  respostas.bot_adicionar_comissao = { status: 200, body: { ok: true, unidades_adicionadas: 3 } };
  const [resp] = await mandar(ctx.webhook, update('/adicionar 3', { from: FUNCIONARIO, nome: 'Rodrigo' }));
  assert.strictEqual(resp.text, '⛔ Só o dono pode adicionar comissão.');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_adicionar_comissao').length, 0);
});

teste('/adicionar 0 e /adicionar 99 batem na faixa 1..50', async (ctx) => {
  for (const texto of ['/adicionar 0', '/adicionar 99', '/adicionar', '/adicionar abc']) {
    const [resp] = await mandar(ctx.webhook, update(texto));
    assert.strictEqual(resp.text, 'Uso: /adicionar 10 (1 a 50)', `para: ${texto}`);
  }
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_adicionar_comissao').length, 0);
});

teste('/adicionar: o extrato bate com o que o /comissao responde depois', async (ctx) => {
  // Supabase falso com estado: a RPC de adicionar move o acumulado que o
  // bot_comissao devolve — é assim que dá pra ver os dois batendo.
  let acumulado = 39;
  respostas.bot_adicionar_comissao = (body) => {
    acumulado += body.p_unidades;
    return { status: 200, body: { ok: true, unidades_adicionadas: body.p_unidades } };
  };
  respostas.bot_comissao = () => ({
    status: 200,
    body: { ...COMISSAO_BASE, unidades_mes: acumulado, comissao: acumulado * 2.5 },
  });

  const [antes] = await mandar(ctx.webhook, update('/comissao'));
  assert.ok(antes.text.includes('Acumulado: *39* produtos'), antes.text);

  const [resp] = await mandar(ctx.webhook, update('/adicionar 3'));
  assert.ok(resp.text.includes('Acumulado: *42* produtos'), resp.text);

  const [depois] = await mandar(ctx.webhook, update('/comissao'));
  assert.ok(depois.text.includes('Acumulado: *42* produtos'), depois.text);
});

teste('/adicionar: erro da RPC não vira adição fantasma', async (ctx) => {
  respostas.bot_adicionar_comissao = { status: 200, body: { ok: false, erro: 'quantidade deve ser de 1 a 50' } };
  const [resp] = await mandar(ctx.webhook, update('/adicionar 3'));
  assert.ok(resp.text.includes('quantidade deve ser de 1 a 50'), resp.text);
  assert.ok(!resp.text.includes('adicionada(s)'), 'não pode confirmar o que não entrou');
});

teste('/adicionar: extrato fora do ar não apaga a confirmação da adição', async (ctx) => {
  respostas.bot_adicionar_comissao = { status: 200, body: { ok: true, unidades_adicionadas: 3 } };
  respostas.bot_comissao = { status: 500, body: { message: 'boom' } };
  const [resp] = await mandar(ctx.webhook, update('/adicionar 3'));
  assert.ok(resp.text.includes('➕ 3 unidade(s) adicionada(s)'), resp.text);
  assert.ok(resp.text.includes('não consegui puxar o extrato'), resp.text);
  assert.ok(!resp.text.includes('boom'), 'não deve vazar o erro cru');
});

// --- Relatório semanal (/semana + domingo 14h) -----------------------------

// Fixture no formato da RPC bot_relatorio_semanal. Números pequenos e
// propositais: 2 do top vendem mais do que têm, 1 caiu, 1 empatou.
const SEMANA_FIXTURE = {
  ok: true,
  periodo: '01/09 a 07/09',
  periodo_anterior: '25/08 a 31/08',
  total: 224,
  total_anterior: 202,
  top: [
    { modelo: 'Ignite 50000 (V500)', qtd: 28, qtd_ant: 18, estoque: 19,
      sabores: [{ sabor: 'Grape ice', qtd: 3 }, { sabor: 'Watermelon ice', qtd: 3 }] },
    { modelo: 'Elfbar 30000', qtd: 10, qtd_ant: 15, estoque: 38, sabores: [] },
    { modelo: 'Oxbar 50000', qtd: 9, qtd_ant: 9, estoque: 17,
      sabores: [{ sabor: 'Strawberry Ice', qtd: 2 }] },
  ],
  top_sabores: [
    { sabor: 'Strawberry Ice', modelo: 'Ignite 5500 (V55)', qtd: 3 },
    { sabor: 'Grape ice', modelo: 'Ignite 50000 (V500)', qtd: 3 },
  ],
  repor: [{ modelo: 'Ignite 50000 (V500)', vendeu: 28, estoque: 19 }],
  parados: [{ modelo: 'Elfbar 45000', estoque: 7 }],
  parados_extra: [{ modelo: 'Stikadinho', estoque: 63 }, { modelo: 'Kitkat', estoque: 47 }],
};

teste('/semana devolve o relatório no formato combinado', async (ctx) => {
  respostas.bot_relatorio_semanal = { status: 200, body: SEMANA_FIXTURE };
  const [resp] = await mandar(ctx.webhook, update('/semana'));

  const rpc = chamadas.filter(c => c.fn === 'bot_relatorio_semanal');
  assert.strictEqual(rpc.length, 1, 'deveria consultar a RPC uma vez');
  assert.strictEqual(rpc[0].body.p_token, 'token-de-teste');

  const t = resp.text;
  assert.ok(t.includes('RELATÓRIO DA SEMANA (01/09 a 07/09)'), t);
  assert.ok(t.includes('*224* unidades vendidas (semana anterior: 202) 🔥'), t);
  assert.ok(t.includes('1. Ignite 50000 (V500) — 28 un (18) 🔥 · estoque 19 ⚠️'), t);
  assert.ok(t.includes('   Grape ice 3 · Watermelon ice 3'), t);
  assert.ok(t.includes('1. Strawberry Ice — 3 un (Ignite 5500 (V55))'), t);
  assert.ok(t.includes('· Ignite 50000 (V500) — vendeu 28, tem 19'), t);
  assert.ok(t.includes('· Elfbar 45000 — 7 un'), t);
  assert.ok(t.includes('🍬 Encalhados: Stikadinho 63 · Kitkat 47'), t);
  assert.ok(!t.includes('R$'), 'relatório semanal não fala em dinheiro');
});

teste('semanal: setas comparam com a semana anterior (🔥 / 📉 / ➡️)', async (ctx) => {
  const t = ctx.mod.montarRelatorioSemanal(SEMANA_FIXTURE);
  assert.ok(t.includes('2. Elfbar 30000 — 10 un (15) 📉'), t);
  assert.ok(t.includes('3. Oxbar 50000 — 9 un (9) ➡️'), t);
  // estoque cobre o que vendeu → sem ⚠️ na linha
  const linhaOxbar = t.split('\n').find(l => l.startsWith('3. Oxbar'));
  assert.ok(!linhaOxbar.includes('⚠️'), linhaOxbar);
});

teste('semanal: sem parados o texto diz isso em vez de sumir com a seção', async (ctx) => {
  const t = ctx.mod.montarRelatorioSemanal({ ...SEMANA_FIXTURE, parados: [] });
  assert.ok(t.includes('📉 *PARADOS*'), t);
  assert.ok(t.includes('· nenhum pod parado 👏'), t);
});

teste('semanal: seção vazia (menos PARADOS) é omitida inteira', async (ctx) => {
  const t = ctx.mod.montarRelatorioSemanal({
    ok: true, periodo: '01/09 a 07/09', total: 0, total_anterior: 0,
    top: [], top_sabores: [], repor: [], parados: [], parados_extra: [],
  });
  assert.ok(!t.includes('TOP MODELOS'), t);
  assert.ok(!t.includes('TOP SABORES'), t);
  assert.ok(!t.includes('REPOR'), t);
  assert.ok(!t.includes('Encalhados'), t);
  assert.ok(t.includes('nenhum pod parado'), t);
  assert.ok(t.includes('*0* unidades vendidas (semana anterior: 0) ➡️'), t);
});

teste('semanal: respeita os limites de cada seção', async (ctx) => {
  const muitos = n => Array.from({ length: n }, (_, i) => i);
  const t = ctx.mod.montarRelatorioSemanal({
    ok: true, periodo: '01/09 a 07/09', total: 99, total_anterior: 1,
    top: muitos(10).map(i => ({ modelo: `Modelo${i}`, qtd: 9, qtd_ant: 1, estoque: 99, sabores: [] })),
    top_sabores: muitos(12).map(i => ({ sabor: `Sabor${i}`, modelo: 'M', qtd: 2 })),
    repor: muitos(10).map(i => ({ modelo: `Repor${i}`, vendeu: 5, estoque: 1 })),
    parados: muitos(9).map(i => ({ modelo: `Parado${i}`, estoque: 3 })),
    parados_extra: muitos(8).map(i => ({ modelo: `Doce${i}`, estoque: 4 })),
  });
  assert.ok(t.includes('6. Modelo5') && !t.includes('7. Modelo6'), 'top: 6 modelos');
  assert.ok(t.includes('8. Sabor7') && !t.includes('9. Sabor8'), 'sabores: 8');
  assert.ok(t.includes('Repor7') && !t.includes('Repor8'), 'repor: 8');
  assert.ok(t.includes('Parado5') && !t.includes('Parado6'), 'parados: 6');
  assert.ok(t.includes('Doce4') && !t.includes('Doce5'), 'encalhados: 5');
});

teste('semanal: RPC fora do ar vira aviso amigável e o bot segue vivo', async (ctx) => {
  respostas.bot_relatorio_semanal = { status: 500, body: { message: 'boom' } };
  const [erro] = await mandar(ctx.webhook, update('/semana'));
  assert.ok(erro.text.includes('Não consegui montar o relatório da semana'), erro.text);
  assert.ok(!erro.text.includes('boom'), 'não deve vazar o erro cru');

  // ok:false também é tratado, e o comando seguinte responde normal
  respostas.bot_relatorio_semanal = { status: 200, body: { ok: false, erro: 'sem dados' } };
  const [recusa] = await mandar(ctx.webhook, update('/semana'));
  assert.ok(recusa.text.includes('Não consegui montar'), recusa.text);

  respostas.bot_relatorio_semanal = { status: 200, body: SEMANA_FIXTURE };
  const [depois] = await mandar(ctx.webhook, update('/semana'));
  assert.ok(depois.text.includes('RELATÓRIO DA SEMANA'), depois.text);
});

teste('semanal: o envio automático vai pro grupo de VENDAS', async (ctx) => {
  respostas.bot_relatorio_semanal = { status: 200, body: SEMANA_FIXTURE };
  await ctx.mod.enviarRelatorioSemanal();
  assert.strictEqual(enviadas.length, 1, JSON.stringify(enviadas));
  assert.strictEqual(String(enviadas[0].chat_id), String(GRUPO_VENDAS));
  assert.ok(enviadas[0].text.includes('RELATÓRIO DA SEMANA'), enviadas[0].text);
});

teste('semanal: o agendamento cai domingo às 14h de Brasília', async (ctx) => {
  const cron = require('node-cron');
  assert.strictEqual(ctx.mod.CRON_RELATORIO_SEMANAL, '0 14 * * 0');
  assert.ok(cron.validate(ctx.mod.CRON_RELATORIO_SEMANAL), 'expressão inválida');

  // Não basta conferir a string: é o node-cron quem decide quando ela dispara.
  const task = cron.schedule(ctx.mod.CRON_RELATORIO_SEMANAL, () => {},
    { timezone: 'America/Sao_Paulo', scheduled: false });
  const proximo = new Date(task.getNextRun());
  task.destroy();

  const emSP = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(proximo);
  assert.ok(/dom/i.test(emSP), `deveria cair num domingo: ${emSP}`);
  assert.ok(/14:00/.test(emSP), `deveria cair às 14:00: ${emSP}`);
});

// --- Grupo de pedidos: /chatid e /setgrupopedidos --------------------------

teste('/chatid responde o id do chat ao dono, em qualquer chat', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/chatid', { chat: -777, nome: 'Lucas' }));
  assert.ok(resp.text.includes('-777'), resp.text);
  assert.ok(resp.text.includes('Chat atual'), resp.text);
});

// É o ponto do comando: o grupo novo ainda NÃO está na lista de chats
// atendidos, e mesmo assim o /chatid tem que responder lá dentro.
teste('/chatid funciona em grupo que o bot ainda não atende', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/chatid', { chat: -999888 }));
  assert.ok(resp.text.includes('-999888'), resp.text);
});

teste('/chatid ignora quem não é dono (chat aleatório não faz o bot falar)', async (ctx) => {
  await mandar(ctx.webhook, update('/chatid', { chat: -999888, from: FUNCIONARIO }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0, `não devia responder: ${JSON.stringify(enviadas)}`);
});

teste('/setgrupopedidos sem argumento grava o chat atual', async (ctx) => {
  respostas.bot_config_set = { status: 200, body: { ok: true } };
  const [resp] = await mandar(ctx.webhook, update('/setgrupopedidos', { chat: -4321 }));

  const rpc = chamadas.filter(c => c.fn === 'bot_config_set');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_key, 'telegram_grupo_pedidos');
  assert.strictEqual(rpc[0].body.p_valor, '-4321');
  assert.ok(resp.text.includes('Grupo de pedidos definido'), resp.text);
});

teste('/setgrupopedidos aceita id explícito e recusa não-dono', async (ctx) => {
  respostas.bot_config_set = { status: 200, body: { ok: true } };
  await mandar(ctx.webhook, update('/setgrupopedidos -100123'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_config_set')[0].body.p_valor, '-100123');

  chamadas.length = 0;
  await mandar(ctx.webhook, update('/setgrupopedidos', { from: FUNCIONARIO }), { esperaResposta: false });
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_config_set').length, 0);
});

teste('com grupo de pedidos configurado, /pedido é recusado no grupo de VENDAS', async (ctx) => {
  respostas.bot_config = (body) => body.p_key === 'telegram_grupo_pedidos'
    ? { status: 200, body: { ok: true, valor: '-4321' } }
    : { status: 200, body: { ok: true, valor: 'ENTREGA,UBER' } };

  const [resp] = await mandar(ctx.webhook, update('/pedido'));
  assert.ok(resp.text.includes('grupo de pedidos'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_reposicao_criar').length, 0);
});

teste('sem a chave configurada, /pedido responde onde for chamado', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 200, body: { ok: true, id: 'x', lista: null, buscar: [], pedir: [], ninguem: [] } };
  const [resp] = await mandar(ctx.webhook, update('/pedido'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_reposicao_criar').length, 1);
  assert.ok(resp.text.includes('REPOSIÇÃO'), resp.text);
});

// --- Parse da lista do fornecedor -----------------------------------------

// Trecho no formato real: emojis, negrito, recados e separadores no meio.
const LISTA_REAL = [
  '━━━━━━━━━━━━━━━',
  '🃏 *IGNITE 5500 (V55)* 🃏',
  '• Strawberry Ice',
  '• Grape Ice',
  '- Blueberry Ice',
  '',
  '📣 RECADOS AOS QUERIDOS CLIENTES',
  'NÃO ACEITAMOS DEVOLUÇÃO',
  'AGRADECEMOS A PREFERÊNCIA 🙏',
  '━━━━━━━━━━━━━━━',
  '🔱 *ELFBAR 30000* 🔱',
  '* Watermelon Bubblegum',
  '• Cherry Cola',
  '',
  '🔥 PROMOÇÃO: leve 10 por R$ 250',
  'Faça seu pedido pelo WhatsApp',
  '🃏 LOST MARY MT 20k 🃏',
  '• Hawaii juice',
  '🎉',
].join('\n');

teste('parse da lista real: pega modelos e sabores, descarta recado e separador', async (ctx) => {
  const itens = ctx.mod.parseListaFornecedor(LISTA_REAL);
  assert.deepStrictEqual(itens, [
    { modelo: 'IGNITE 5500 (V55)', sabor: 'Strawberry Ice' },
    { modelo: 'IGNITE 5500 (V55)', sabor: 'Grape Ice' },
    { modelo: 'IGNITE 5500 (V55)', sabor: 'Blueberry Ice' },
    { modelo: 'ELFBAR 30000', sabor: 'Watermelon Bubblegum' },
    { modelo: 'ELFBAR 30000', sabor: 'Cherry Cola' },
    { modelo: 'LOST MARY MT 20k', sabor: 'Hawaii juice' },
  ]);
});

teste('parse: sabor antes de qualquer modelo é descartado, e repetido não duplica', async (ctx) => {
  const itens = ctx.mod.parseListaFornecedor(
    '• Orfao sem modelo\n🃏 IGNITE 5500 🃏\n• Grape\n• Grape\n• grape',
  );
  assert.deepStrictEqual(itens, [{ modelo: 'IGNITE 5500', sabor: 'Grape' }]);
});

// --- /fornecedor lendo qualquer formato (IA + plano B) ---------------------

// Cadastro falso (formato da bot_ler_estoque).
const CADASTRO = {
  status: 200,
  body: [
    { modelo: 'Ignite 40000 Mix (V400Mix)', sabores: [
      { sabor: 'Grape Pop Peach Ice', qty: 0 }, { sabor: 'Mighty Melon Menthol', qty: 1 },
      { sabor: 'Strawberry Kiwi Ice', qty: 3 }] },
    { modelo: 'Rabbeats RC50000', sabores: [{ sabor: 'Watermelon Ice', qty: 0 }, { sabor: 'Triple Berry', qty: 2 }] },
    { modelo: 'TheBlackSheep 40000 DualFlavor', sabores: [{ sabor: 'Banana Ice / Mint', qty: 1 }] },
    { modelo: 'Dinner Lady 50000 DualFlavor', sabores: [{ sabor: 'Menthol Passion Fruit Ice', qty: 0 }] },
    { modelo: 'Ignite 50000 (V500)', sabores: [{ sabor: 'Grape Ice', qty: 4 }] },
    { modelo: 'Elfbar 30000', sabores: [{ sabor: 'Cherry Cola', qty: 2 }, { sabor: 'Watermelon Bubblegum', qty: 0 }] },
    { modelo: 'Elfbar 40000 Ice King', sabores: [{ sabor: 'Blue Razz Ice', qty: 2 }, { sabor: 'Pink Lemonade', qty: 0 }] },
    { modelo: 'Elfbar 40000 Create', sabores: [
      { sabor: 'Aurora Berries', qty: 0 }, { sabor: 'Pink Lemonade', qty: 1 }, { sabor: 'Strawberry Raspberry Frost', qty: 0 }] },
    { modelo: 'Elfbar 15000', sabores: [{ sabor: 'Grape Ice', qty: 1 }] },
    { modelo: 'Ignite 40000 (V400)', sabores: [{ sabor: 'Menthol', qty: 1 }] },
  ],
};

// O exemplo real que o dono mandou.
const LISTA_EXEMPLO = [
  'IGNITE V400 MIX',
  '🍇 2- Grape Pop / Peach Ice',
  '🍈 1- Mighty Melon / Menthol',
  '',
  '⸻',
  '',
  'RABBEATS RC50K',
  '🍉 2- Watermelon Ice',
  '🫐 3- Triple Berry',
  '',
  'DINER LADY DUAL FLAVOR 50K',
  '🌿 3- Menthol / Passion Fruit Ice',
].join('\n');

// Lista bagunçada inventada: abreviação, preço no meio, sem quantidade,
// português misturado, recado.
const LISTA_BAGUNCADA = [
  '*** LISTA DO DIA 07/10 ***',
  'Pedido mínimo 10 un!!',
  'ign v400mix',
  'grape pop peach ice ..... R$ 48',
  'strawbery kiwi ice R$48',
  'elf 30k',
  'cherry cola',
  'melancia chiclete',
  'TBS 40k dual',
  'banana ice/mint - 3un',
  'obrigado pela preferência',
].join('\n');

// Roteia o Claude falso pela tarefa: leitura da lista, ligação de modelos ou
// de sabores. Parte não configurada responde erro (cai no plano B).
function roteiroClaude({ extracao, modelos, sabores } = {}) {
  respostaClaude = (body) => {
    if (String(body.system).startsWith('Você lê listas')) return extracao ? claudeJson({ itens: extracao }) : null;
    const props = body.output_config.format.schema.properties.ligacoes.items.properties;
    if (props.fornecedor) return modelos ? claudeJson({ ligacoes: modelos }) : null;
    return sabores ? claudeJson({ ligacoes: sabores }) : null;
  };
}

function mostrar(nome, texto) {
  if (process.env.MOSTRAR) console.log(`\n----- ${nome} -----\n${texto}\n`);
}

teste('chaveNome liga os exemplos do dono sem IA', async (ctx) => {
  const { chaveNome, chavesModeloSistema } = ctx.mod;
  assert.ok(chavesModeloSistema('Ignite 40000 Mix (V400Mix)').has(chaveNome('IGNITE V400 MIX')));
  assert.ok(chavesModeloSistema('Rabbeats RC50000').has(chaveNome('RABBEATS RC50K')));
  assert.ok(chavesModeloSistema('TheBlackSheep 40000 DualFlavor').has(chaveNome('THE BLACK SHEEP 40K — DUAL FLAVOR')));
  // "DINER" com um N só não liga na normalização: é trabalho pra IA.
  assert.ok(!chavesModeloSistema('Dinner Lady 50000 DualFlavor').has(chaveNome('DINER LADY DUAL FLAVOR 50K')));
});

teste('exemplo real COM IA: lê, liga (DINER pela regra) e manda nomes do sistema + quantidade', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 5, nao_casaram: 0 } };
  roteiroClaude({
    extracao: [
      { modelo: 'IGNITE V400 MIX', sabor: 'Grape Pop / Peach Ice', qtd: 2 },
      { modelo: 'IGNITE V400 MIX', sabor: 'Mighty Melon / Menthol', qtd: 1 },
      { modelo: 'RABBEATS RC50K', sabor: 'Watermelon Ice', qtd: 2 },
      { modelo: 'RABBEATS RC50K', sabor: 'Triple Berry', qtd: 3 },
      { modelo: 'DINER LADY DUAL FLAVOR 50K', sabor: 'Menthol / Passion Fruit Ice', qtd: 3 },
    ],
  });
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${LISTA_EXEMPLO}`));
  mostrar('EXEMPLO REAL (com IA)', resp.text);

  const p = chamadas.find(c => c.fn === 'bot_fornecedor_importar').body.p_itens;
  assert.deepStrictEqual(p, [
    { modelo: 'Ignite 40000 Mix (V400Mix)', sabor: 'Grape Pop Peach Ice', qtd: 2 },
    { modelo: 'Ignite 40000 Mix (V400Mix)', sabor: 'Mighty Melon Menthol', qtd: 1 },
    { modelo: 'Rabbeats RC50000', sabor: 'Watermelon Ice', qtd: 2 },
    { modelo: 'Rabbeats RC50000', sabor: 'Triple Berry', qtd: 3 },
    { modelo: 'Dinner Lady 50000 DualFlavor', sabor: 'Menthol Passion Fruit Ice', qtd: 3 },
  ]);
  assert.strictEqual(chamadasClaude[0].model, 'claude-haiku-4-5-20251001');
  assert.strictEqual(chamadasClaude[0].output_config.format.type, 'json_schema');
  // Todos os 3 modelos ligados pela regra das partes: nenhuma ligação foi pra IA.
  assert.strictEqual(chamadasClaude.length, 1, 'só a leitura da lista usa IA');
  assert.ok(resp.text.startsWith('✅ *5 sabores reconhecidos em 3 modelos*'), resp.text);
  assert.ok(resp.text.includes('Lista lida com IA'), resp.text);
  assert.ok(!resp.text.includes('não encontrado'), resp.text);
});

teste('exemplo real SEM IA (API fora): plano B lê "2- sabor" e a regra liga os 5', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 5, nao_casaram: 0 } };
  // respostaClaude null = toda chamada à IA dá erro
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${LISTA_EXEMPLO}`));
  mostrar('EXEMPLO REAL (sem IA)', resp.text);

  assert.deepStrictEqual(ctx.mod.parseListaFornecedor(LISTA_EXEMPLO), [
    { modelo: 'IGNITE V400 MIX', sabor: 'Grape Pop / Peach Ice', qtd: 2 },
    { modelo: 'IGNITE V400 MIX', sabor: 'Mighty Melon / Menthol', qtd: 1 },
    { modelo: 'RABBEATS RC50K', sabor: 'Watermelon Ice', qtd: 2 },
    { modelo: 'RABBEATS RC50K', sabor: 'Triple Berry', qtd: 3 },
    { modelo: 'DINER LADY DUAL FLAVOR 50K', sabor: 'Menthol / Passion Fruit Ice', qtd: 3 },
  ]);
  assert.ok(resp.text.startsWith('✅ *5 sabores reconhecidos em 3 modelos*'), resp.text);
  assert.ok(resp.text.includes('Lista lida sem IA (a IA falhou)'), resp.text);
  const p = chamadas.find(c => c.fn === 'bot_fornecedor_importar').body.p_itens;
  assert.deepStrictEqual(p[4], { modelo: 'Dinner Lady 50000 DualFlavor', sabor: 'Menthol Passion Fruit Ice', qtd: 3 });
});

teste('formato ANTIGO (🃏 + bullet) continua funcionando sem IA', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 2, nao_casaram: 4 } };
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${LISTA_REAL}`));
  mostrar('FORMATO ANTIGO (sem IA)', resp.text);

  const p = chamadas.find(c => c.fn === 'bot_fornecedor_importar').body.p_itens;
  assert.strictEqual(p.length, 6);
  // ELFBAR 30000 liga pela normalização; Cherry Cola e Watermelon Bubblegum existem.
  assert.ok(p.some(x => x.modelo === 'Elfbar 30000' && x.sabor === 'Cherry Cola' && x.qtd === null), JSON.stringify(p));
  assert.ok(resp.text.startsWith('✅ *2 sabores reconhecidos em 1 modelo*'), resp.text);
  // IGNITE 5500 não existe no cadastro: aparece UMA vez, com quantos sabores.
  assert.ok(resp.text.includes('❓ *Modelo não encontrado (2):*'), resp.text);
  assert.ok(resp.text.includes('• IGNITE 5500 (V55) (3 sabores)'), resp.text);
  assert.ok(resp.text.includes('• LOST MARY MT 20k (1 sabor)'), resp.text);
  assert.ok(!resp.text.includes('Strawberry Ice'), 'sabor de modelo não encontrado não é listado um por um');
  assert.ok(resp.text.includes('/apelido'), resp.text);
});

teste('lista bagunçada: IA lê; TBS pela regra; IA só liga com certeza ALTA', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 3, nao_casaram: 2 } };
  roteiroClaude({
    extracao: [
      { modelo: 'ign v400mix', sabor: 'grape pop peach ice', qtd: null },
      { modelo: 'ign v400mix', sabor: 'strawbery kiwi ice', qtd: null },
      { modelo: 'elf 30k', sabor: 'cherry cola', qtd: null },
      { modelo: 'elf 30k', sabor: 'melancia chiclete', qtd: null },
      { modelo: 'TBS 40k dual', sabor: 'banana ice/mint', qtd: 3 },
    ],
    modelos: [
      { fornecedor: 'ign v400mix', sistema: 'Ignite 40000 Mix (V400Mix)', certeza: 'alta' },
      { fornecedor: 'elf 30k', sistema: 'Elfbar 30000', certeza: 'alta' },
    ],
    sabores: [
      { id: 1, sistema: 'Strawberry Kiwi Ice', certeza: 'alta' },
      { id: 3, sistema: 'Watermelon Bubblegum', certeza: 'media' }, // não vale
    ],
  });
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${LISTA_BAGUNCADA}`));
  mostrar('LISTA BAGUNÇADA (com IA)', resp.text);

  // TBS = TheBlackSheep pela regra; "ign" e "elf" não são marca: foram pra IA.
  assert.ok(resp.text.startsWith('✅ *4 sabores reconhecidos em 3 modelos*'), resp.text);
  assert.ok(resp.text.includes('❓ *Sabor não encontrado (1):*\n• Elfbar 30000 · melancia chiclete'), resp.text);
  assert.ok(!resp.text.includes('Modelo não encontrado'), resp.text);
  const p = chamadas.find(c => c.fn === 'bot_fornecedor_importar').body.p_itens;
  assert.deepStrictEqual(p[1], { modelo: 'Ignite 40000 Mix (V400Mix)', sabor: 'Strawberry Kiwi Ice', qtd: null });
  // Modelo ligado, sabor não: vai com o modelo do sistema e o sabor original.
  assert.deepStrictEqual(p[3], { modelo: 'Elfbar 30000', sabor: 'melancia chiclete', qtd: null });
});

teste('IA apontando nome que não existe no cadastro é ignorada', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 0, nao_casaram: 1 } };
  roteiroClaude({
    extracao: [{ modelo: 'XPTO 9000', sabor: 'Mango', qtd: 1 }],
    modelos: [{ fornecedor: 'XPTO 9000', sistema: 'Xpto 9000 Inventado', certeza: 'alta' }],
  });
  const [resp] = await mandar(ctx.webhook, update('/fornecedor\nXPTO 9000\n1- Mango'));
  assert.ok(resp.text.startsWith('✅ *0 sabores reconhecidos em 0 modelos*'), resp.text);
  assert.ok(resp.text.includes('• XPTO 9000 (1 sabor)'), resp.text);
});

teste('resposta da IA cortada (max_tokens) cai no plano B', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 4, nao_casaram: 1 } };
  respostaClaude = () => claudeJson({ itens: [] }, 'max_tokens');
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${LISTA_EXEMPLO}`));
  assert.ok(resp.text.includes('Lista lida sem IA'), resp.text);
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_fornecedor_importar').body.p_itens.length, 5);
});

// Os exemplos do dono: a qual modelo do sistema cada nome do fornecedor liga,
// SEM IA. "BC PRO 40K" empata entre Ice King e Create e é decidido pelos sabores.
teste('regra das partes: os 8 exemplos do dono ligam no modelo certo', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 9, nao_casaram: 2 } };
  const lista = [
    'ELFBAR ICE KING 40K', '1- Blue Razz Ice',
    'ELFBAR BC 15K', '1- Grape Ice',
    'ELFBAR TE30K', '1- Cherry Cola',
    'ELFBAR BC PRO 40K', '2- Aurora Berries', '2- Strawberry Raspberry Frost', '1- Peach +',
    'IGNITE V400 MIX', '2- Grape Pop / Peach Ice',
    'RABBEATS RC50K', '2- Triple Berry',
    'THE BLACK SHEEP 40K — DUAL FLAVOR', '1- Banana Ice / Mint',
    'DINER LADY DUAL FLAVOR 50K', '3- Menthol / Passion Fruit Ice',
    'XPTO SUPER 9K', '1- Mango',
  ].join('\n');
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${lista}`));
  mostrar('8 EXEMPLOS (sem IA)', resp.text);

  const p = chamadas.find(c => c.fn === 'bot_fornecedor_importar').body.p_itens;
  const modeloDe = sabor => p.find(x => x.sabor.toLowerCase().replace(/[^a-z]/g, '') === sabor.toLowerCase().replace(/[^a-z]/g, '')).modelo;
  const esperado = {
    'Blue Razz Ice': 'Elfbar 40000 Ice King',
    'Grape Ice': 'Elfbar 15000',
    'Cherry Cola': 'Elfbar 30000',
    'Aurora Berries': 'Elfbar 40000 Create',
    'Strawberry Raspberry Frost': 'Elfbar 40000 Create',
    'Grape Pop Peach Ice': 'Ignite 40000 Mix (V400Mix)',
    'Triple Berry': 'Rabbeats RC50000',
    'Banana Ice / Mint': 'TheBlackSheep 40000 DualFlavor',
    'Menthol Passion Fruit Ice': 'Dinner Lady 50000 DualFlavor',
  };
  for (const [sabor, modelo] of Object.entries(esperado)) assert.strictEqual(modeloDe(sabor), modelo, sabor);
  assert.ok(resp.text.startsWith('✅ *9 sabores reconhecidos em 8 modelos*'), resp.text);
  assert.ok(resp.text.includes('❓ *Modelo não encontrado (1):*\n• XPTO SUPER 9K (1 sabor)'), resp.text);
  assert.ok(resp.text.includes('❓ *Sabor não encontrado (1):*\n• Elfbar 40000 Create · Peach +'), resp.text);
});

teste('empate que nem os sabores desfazem: não liga (não chuta)', async (ctx) => {
  const sistemas = ['Elfbar 40000 Ice King', 'Elfbar 40000 Create'].map(ctx.mod.partesSistema);
  const cadastro = new Map([['Elfbar 40000 Ice King', ['Pink Lemonade']], ['Elfbar 40000 Create', ['Pink Lemonade']]]);
  const marcas = new Set(['elfbar']);
  // Pink Lemonade existe nos dois: continua empatado.
  assert.strictEqual(ctx.mod.escolherModelo('ELFBAR BC PRO 40K', ['Pink Lemonade'], sistemas, cadastro, marcas), null);
  // Palavra em comum decide antes dos sabores.
  assert.strictEqual(ctx.mod.escolherModelo('ELFBAR ICE KING 40K', ['Pink Lemonade'], sistemas, cadastro, marcas), 'Elfbar 40000 Ice King');
});

teste('/apelido cadastrado tem prioridade sobre a regra (quando o banco expõe a leitura)', async (ctx) => {
  respostas.bot_ler_estoque = CADASTRO;
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 1, nao_casaram: 0 } };
  // Pela regra, "ELFBAR BC 15K" iria pro Elfbar 15000; o apelido manda pro Create.
  respostas.bot_fornecedor_apelidos = { status: 200, body: [{ apelido: 'ELFBAR BC 15K', modelo: 'Elfbar 40000 Create' }] };
  await mandar(ctx.webhook, update('/fornecedor\nELFBAR BC 15K\n1- Aurora Berries'));
  const p = chamadas.find(c => c.fn === 'bot_fornecedor_importar').body.p_itens;
  assert.deepStrictEqual(p[0], { modelo: 'Elfbar 40000 Create', sabor: 'Aurora Berries', qtd: 1 });
});

teste('lista bagunçada SEM IA: avisa que não achou item em vez de importar lixo', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${LISTA_BAGUNCADA}`));
  mostrar('LISTA BAGUNÇADA (sem IA)', resp.text);
  assert.ok(resp.text.includes('Não achei nenhum item'), resp.text);
  assert.ok(resp.text.includes('li sem IA'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_fornecedor_importar').length, 0);
});

teste('/fornecedor sozinho espera a lista na mensagem seguinte', async (ctx) => {
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 6, nao_casaram: 0 } };

  const [aviso] = await mandar(ctx.webhook, update('/fornecedor'));
  assert.ok(aviso.text.includes('próxima mensagem'), aviso.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_fornecedor_importar').length, 0);

  const [resp] = await mandar(ctx.webhook, update(LISTA_REAL));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_fornecedor_importar').length, 1);
  assert.ok(resp.text.includes('Lista importada') || resp.text.includes('reconhecidos'), resp.text);
});

// A lista tem dezenas de linhas começando com "-": sem o desvio, a primeira
// delas cairia na rota de BAIXA DE ESTOQUE.
teste('lista pendente não é confundida com baixa de estoque', async (ctx) => {
  respostas.bot_fornecedor_importar = { status: 200, body: { ok: true, casaram: 6, nao_casaram: 0 } };
  await mandar(ctx.webhook, update('/fornecedor'));
  await mandar(ctx.webhook, update(LISTA_REAL));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0,
    'a lista não podia virar movimento de estoque');
});

teste('conversa curta depois do /fornecedor NÃO é tratada como lista', async (ctx) => {
  await mandar(ctx.webhook, update('/fornecedor'));
  chamadas.length = 0;
  await mandar(ctx.webhook, update('beleza, já mando'), { esperaResposta: false });
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_fornecedor_importar').length, 0);
});

teste('/fornecedor com lista sem nenhum item reconhecível avisa em vez de importar', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update(
    '/fornecedor\nbom dia\ncomo vai\ntudo certo por aí\nabraço\nfalou mesmo\n' + 'x'.repeat(200),
  ));
  assert.ok(resp.text.includes('Não achei nenhum item'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_fornecedor_importar').length, 0);
});

teste('/fornecedor é recusado pro funcionário', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update(`/fornecedor\n${LISTA_REAL}`, { from: FUNCIONARIO }));
  assert.ok(resp.text.includes('Só o dono'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_fornecedor_importar').length, 0);
});

// --- /apelido --------------------------------------------------------------

teste('/apelido TE 30K = Elfbar 30000 grava os dois lados', async (ctx) => {
  respostas.bot_fornecedor_apelido = {
    status: 200, body: { ok: true, apelido: 'TE 30K', modelo: 'Elfbar 30000' },
  };
  const [resp] = await mandar(ctx.webhook, update('/apelido TE 30K = Elfbar 30000'));

  const rpc = chamadas.filter(c => c.fn === 'bot_fornecedor_apelido');
  assert.strictEqual(rpc[0].body.p_apelido, 'TE 30K');
  assert.strictEqual(rpc[0].body.p_modelo, 'Elfbar 30000');
  assert.ok(resp.text.includes('Apelido gravado'), resp.text);
});

teste('/apelido com modelo inexistente mostra o erro da RPC', async (ctx) => {
  respostas.bot_fornecedor_apelido = {
    status: 200, body: { ok: false, erro: 'modelo não encontrado no sistema' },
  };
  const [resp] = await mandar(ctx.webhook, update('/apelido TE 30K = Naoexiste 999'));
  assert.ok(resp.text.includes('modelo não encontrado no sistema'), resp.text);
});

teste('/apelido sem o "=" mostra o uso', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/apelido TE 30K Elfbar'));
  assert.ok(resp.text.includes('Uso:'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_fornecedor_apelido').length, 0);
});

// --- Atacado ---------------------------------------------------------------

// Item de baixa no formato real da bot_movimentar_estoque (cada baixa cria uma
// venda própria, por isso um sale_id por item).
function baixaOk({ saleId = '77', model = 'Elfbar 30000', flavor = 'Cherry', qty = 6, after = 4 } = {}) {
  return {
    input: `${model} ${flavor}`.toLowerCase(), status: 'ok', direction: 'baixa', qty,
    flavor_id: 'f-uuid', model, flavor, stock_before: after + qty, stock_after: after,
    sale_id: saleId, unit_price: 75.0, sem_preco: false,
  };
}

teste('venda com "atacado" tira a palavra do produto e marca a venda PELO ID', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [baixaOk()] } };
  respostas.bot_marcar_atacado = {
    status: 200, body: { ok: true, ja_marcada: false, sale_id: '77', unidades: 6, quando: '14/09 19:32' },
  };
  const [resp] = await mandar(ctx.webhook, update('-6 elfbar 30000 cherry atacado'));

  // A palavra de controle NÃO pode ir junto na busca do produto.
  const mov = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.deepStrictEqual(mov[0].body.p_items, [{ produto: 'elfbar 30000 cherry', qty: -6 }]);

  const marca = chamadas.filter(c => c.fn === 'bot_marcar_atacado');
  assert.strictEqual(marca.length, 1, 'deveria marcar a venda');
  assert.strictEqual(marca[0].body.p_sale_id, '77', 'tem que marcar PELO ID da venda registrada');

  assert.ok(resp.text.includes('Baixa registrada (ATACADO)'), resp.text);
  assert.ok(resp.text.includes('*ATACADO:* 6x Elfbar 30000 – Cherry'), resp.text);
});

teste('ATACADO em maiúscula e no meio da linha também vale', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [baixaOk()] } };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true } };
  await mandar(ctx.webhook, update('-6 ATACADO elfbar 30000 cherry'));
  const mov = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.deepStrictEqual(mov[0].body.p_items, [{ produto: 'elfbar 30000 cherry', qty: -6 }]);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 1);
});

// Defesa: se um item vier sem sale_id, a RPC recusa ('sale_id obrigatório') e
// o aviso é DAQUELE item — nunca um chute em "a última venda".
teste('item sem sale_id vira aviso do item, sem chutar outra venda', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'baixa', model: 'Elfbar 30000',
        flavor: 'Cherry', qty: 6, stock_after: 4,
      }],
    },
  };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: false, erro: 'sale_id obrigatório' } };
  const [resp] = await mandar(ctx.webhook, update('-6 elfbar 30000 cherry atacado'));

  const marca = chamadas.filter(c => c.fn === 'bot_marcar_atacado');
  assert.strictEqual(marca[0].body.p_sale_id, null, 'sem id, manda null e deixa a RPC recusar');
  assert.ok(resp.text.includes('Não marquei'), resp.text);
  assert.ok(resp.text.includes('Elfbar 30000 – Cherry'), resp.text);
});

teste('várias baixas + ATACADO marca TODAS as vendas da mensagem', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [
        baixaOk({ saleId: '77', model: 'Elfbar 30000', flavor: 'Cherry', qty: 6 }),
        baixaOk({ saleId: '78', model: 'Ignite 5500', flavor: 'Grape Ice', qty: 2 }),
      ],
    },
  };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };

  const [resp] = await mandar(ctx.webhook, update('-6 elfbar 30000 cherry atacado\n-2 ignite 5500 grape ice'));

  const marca = chamadas.filter(c => c.fn === 'bot_marcar_atacado');
  assert.strictEqual(marca.length, 2, 'as DUAS vendas da mensagem têm que ser marcadas');
  assert.deepStrictEqual(marca.map(c => c.body.p_sale_id).sort(), ['77', '78']);
  assert.ok(resp.text.includes('*ATACADO:* 6x Elfbar 30000 – Cherry, 2x Ignite 5500 – Grape Ice'), resp.text);
});

// Falha numa venda não pode derrubar as outras nem desfazer nada: avisa só a
// que ficou de fora.
teste('falha em uma das vendas avisa SÓ ela, e as outras seguem marcadas', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [
        baixaOk({ saleId: '77', model: 'Elfbar 30000', flavor: 'Cherry', qty: 6 }),
        baixaOk({ saleId: '78', model: 'Ignite 5500', flavor: 'Grape Ice', qty: 2 }),
      ],
    },
  };
  respostas.bot_marcar_atacado = (body) => body.p_sale_id === '78'
    ? { status: 200, body: { ok: false, erro: 'venda não encontrada' } }
    : { status: 200, body: { ok: true, ja_marcada: false } };

  const [resp] = await mandar(ctx.webhook, update('-6 elfbar 30000 cherry atacado\n-2 ignite 5500 grape ice'));

  assert.ok(resp.text.includes('*ATACADO:* 6x Elfbar 30000 – Cherry'), resp.text);
  assert.ok(resp.text.includes('Não marquei *Ignite 5500 – Grape Ice*'), resp.text);
  assert.ok(resp.text.includes('venda não encontrada'), resp.text);
  assert.ok(!resp.text.includes('2x Ignite 5500 – Grape Ice'), 'a que falhou não pode aparecer como marcada');
});

teste('venda normal não vira atacado nem chama a RPC de marca', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [baixaOk()] } };
  const [resp] = await mandar(ctx.webhook, update('-6 elfbar 30000 cherry'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
  assert.ok(resp.text.includes('Baixa registrada!'), resp.text);
  assert.ok(!resp.text.includes('ATACADO'), resp.text);
});

// Produto que não existe não pode gerar marca: marcaria a venda ANTERIOR.
teste('atacado em baixa que falhou não marca venda nenhuma', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200, body: { resultados: [{ status: 'nao_encontrado', input: 'elfbari cherry' }] },
  };
  const [resp] = await mandar(ctx.webhook, update('-6 elfbari cherry atacado'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0,
    'sem baixa não pode marcar a venda anterior');
  assert.ok(resp.text.includes('Produto não encontrado'), resp.text);
});

teste('"-6 atacado" (só a palavra) é formato inválido, não venda', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('-6 atacado'));
  assert.ok(resp.text.includes('Formato inválido'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
});

teste('falha ao marcar atacado avisa no grupo (não some em silêncio)', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [baixaOk()] } };
  respostas.bot_marcar_atacado = { status: 404, body: { message: 'Could not find the function' } };
  const [resp] = await mandar(ctx.webhook, update('-6 elfbar 30000 cherry atacado'));
  assert.ok(resp.text.includes('Baixa registrada (ATACADO)'), resp.text);
  assert.ok(resp.text.includes('bot_marcar_atacado'), resp.text);
  assert.ok(resp.text.includes('/atacado'), resp.text);
});

teste('venda já marcada não duplica a palavra, só avisa', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [baixaOk()] } };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: true } };
  const [resp] = await mandar(ctx.webhook, update('-6 elfbar 30000 cherry atacado'));
  assert.ok(resp.text.includes('Já estava marcada'), resp.text);
});

teste('entrada com a palavra atacado limpa o texto mas não marca nada', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'entrada', model: 'Elfbar 30000',
        flavor: 'Cherry', qty: 6, stock_after: 10,
      }],
    },
  };
  await mandar(ctx.webhook, update('+6 elfbar 30000 cherry atacado', { chat: GRUPO_REPOSICAO }));
  const mov = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.deepStrictEqual(mov[0].body.p_items, [{ produto: 'elfbar 30000 cherry', qty: 6 }]);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
});

// --- /atacado como CABEÇALHO (o bug do pedido não debitado) ----------------
//
// O Rodrigo mandou "/atacado" e colou o pedido embaixo. O comando venceu, as
// linhas de baixa foram ignoradas SEM AVISO, nenhum estoque saiu, e o bot
// ainda foi oferecer pra marcar a venda ANTERIOR (de outro pedido).

teste('REGRESSÃO: "/atacado" + baixas debita tudo e marca tudo', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [
        baixaOk({ saleId: '77', model: 'Elfbar 30000', flavor: 'Cherry', qty: 2, after: 10 }),
        baixaOk({ saleId: '78', model: 'Ignite 50000', flavor: 'Grape Ice', qty: 3, after: 7 }),
      ],
    },
  };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };

  const [resp] = await mandar(ctx.webhook, update('/atacado\n-2 elfbar 30000 cherry\n-3 ignite 50000 grape ice'));

  // 1. As duas baixas TÊM que sair do estoque.
  const mov = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(mov.length, 1, 'as linhas de baixa não podem ser ignoradas');
  assert.deepStrictEqual(mov[0].body.p_items, [
    { produto: 'elfbar 30000 cherry', qty: -2 },
    { produto: 'ignite 50000 grape ice', qty: -3 },
  ]);

  // 2. As duas vendas marcadas como atacado.
  const marca = chamadas.filter(c => c.fn === 'bot_marcar_atacado');
  assert.deepStrictEqual(marca.map(c => c.body.p_sale_id).sort(), ['77', '78']);

  // 3. E NUNCA olhar a venda anterior quando a mensagem traz itens.
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0,
    'mensagem com itens não pode mexer em venda anterior');

  assert.ok(resp.text.includes('2x Elfbar 30000 – Cherry'), resp.text);
  assert.ok(resp.text.includes('3x Ignite 50000 – Grape Ice'), resp.text);
});

teste('"atacado" sem barra como cabeçalho vale igual', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [
        baixaOk({ saleId: '1', model: 'Elfbar 30000', flavor: 'Cherry', qty: 2 }),
        baixaOk({ saleId: '2', model: 'Ignite 50000', flavor: 'Grape', qty: 3 }),
        baixaOk({ saleId: '3', model: 'Oxbar 30000', flavor: 'White Grape', qty: 1 }),
      ],
    },
  };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };

  await mandar(ctx.webhook, update('atacado\n-2 elfbar 30000 cherry\n-3 ignite 50000 grape\n-1 oxbar 30000 white grape'));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1);
  assert.deepStrictEqual(
    chamadas.filter(c => c.fn === 'bot_marcar_atacado').map(c => c.body.p_sale_id).sort(),
    ['1', '2', '3'],
  );
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0);
});

teste('cabeçalho de atacado no FIM da mensagem também vale', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200, body: { resultados: [baixaOk({ saleId: '77', qty: 2 })] },
  };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };
  await mandar(ctx.webhook, update('-2 elfbar 30000 cherry\n/atacado'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 1);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0);
});

// O pior sintoma do bug era o silêncio.
teste('mensagem com cabeçalho e nenhum item explica, e não toca em venda anterior', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/atacado bom dia pessoal'));
  assert.ok(resp.text.includes('Não reconheci item nenhum'), resp.text);
  assert.ok(resp.text.includes('/atacado'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
});

teste('cabeçalho de atacado com linha barrada pela regra de grupo não fica mudo', async (ctx) => {
  // Entrada (+) no grupo de VENDAS: barrada. A mensagem não pode sumir calada.
  const respostasBot = await mandar(ctx.webhook, update('/atacado\n+2 elfbar 30000 cherry'));
  const textos = respostasBot.map(r => r.text).join('\n');
  await new Promise(r => setTimeout(r, 150));
  const todos = enviadas.map(r => r.text).join('\n');
  assert.ok(todos.includes('Reposição é no grupo de reposição') || textos.includes('Reposição'), todos);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0);
});

// --- /atacado sozinho: marca direto, com desfazer -------------------------

const ULTIMA_VENDA = {
  status: 200,
  body: {
    ok: true, sale_id: '77', unidades: 6, itens: '6x Elfbar 30000 Cherry',
    quando: '14/09 16:31', ja_marcada: false,
  },
};

teste('/atacado sozinho marca a última venda na hora (sem confirmar)', async (ctx) => {
  respostas.bot_ultima_venda = ULTIMA_VENDA;
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };

  const [resp] = await mandar(ctx.webhook, update('/atacado'));

  const marca = chamadas.filter(c => c.fn === 'bot_marcar_atacado');
  assert.strictEqual(marca.length, 1, 'tem que marcar direto, sem etapa de confirmação');
  assert.strictEqual(marca[0].body.p_sale_id, '77');
  assert.ok(resp.text.includes('Marquei como atacado'), resp.text);
  assert.ok(resp.text.includes('6x Elfbar 30000 Cherry'), resp.text);
  assert.ok(resp.text.includes('16:31'), resp.text);
  assert.ok(resp.text.includes('/desatacado'), resp.text);
});

teste('/atacado sozinho usa a janela de 30 minutos', async (ctx) => {
  respostas.bot_ultima_venda = ULTIMA_VENDA;
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true } };
  await mandar(ctx.webhook, update('/atacado'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda')[0].body.p_minutos, 30);
});

teste('"atacado" sozinho, sem barra, também corrige', async (ctx) => {
  respostas.bot_ultima_venda = ULTIMA_VENDA;
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };
  const [resp] = await mandar(ctx.webhook, update('atacado'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 1);
  assert.ok(resp.text.includes('Marquei como atacado'), resp.text);
});

teste('/desatacado desfaz a marca da venda que acabou de ser marcada', async (ctx) => {
  respostas.bot_ultima_venda = ULTIMA_VENDA;
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };
  respostas.bot_desmarcar_atacado = { status: 200, body: { ok: true } };

  await mandar(ctx.webhook, update('/atacado'));
  const [resp] = await mandar(ctx.webhook, update('/desatacado'));

  const des = chamadas.filter(c => c.fn === 'bot_desmarcar_atacado');
  assert.strictEqual(des.length, 1);
  assert.strictEqual(des[0].body.p_sale_id, '77', 'tem que desfazer a MESMA venda');
  assert.ok(resp.text.includes('removida'), resp.text);
});

teste('/desatacado desfaz TODAS as vendas da última marcação automática', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [
        baixaOk({ saleId: '77', model: 'Elfbar 30000', flavor: 'Cherry', qty: 2 }),
        baixaOk({ saleId: '78', model: 'Ignite 50000', flavor: 'Grape Ice', qty: 3 }),
      ],
    },
  };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };
  respostas.bot_desmarcar_atacado = { status: 200, body: { ok: true } };

  await mandar(ctx.webhook, update('/atacado\n-2 elfbar 30000 cherry\n-3 ignite 50000 grape ice'));
  await mandar(ctx.webhook, update('/desatacado'));

  assert.deepStrictEqual(
    chamadas.filter(c => c.fn === 'bot_desmarcar_atacado').map(c => c.body.p_sale_id).sort(),
    ['77', '78'],
  );
});

teste('/desatacado sem marcação recente avisa em vez de chutar', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/desatacado'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_desmarcar_atacado').length, 0);
  assert.ok(resp.text.includes('Não tenho marcação recente'), resp.text);
});

teste('/atacado em venda já marcada avisa e oferece desfazer', async (ctx) => {
  respostas.bot_ultima_venda = {
    status: 200,
    body: {
      ok: true, sale_id: '77', unidades: 6, itens: '6x Elfbar 30000 Cherry',
      quando: '14/09 16:31', ja_marcada: true,
    },
  };
  const [resp] = await mandar(ctx.webhook, update('/atacado'));
  assert.ok(resp.text.includes('já estava marcada'), resp.text);
  assert.ok(resp.text.includes('/desatacado'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0,
    'não precisa remarcar o que já está marcado');
});

teste('/atacado sem venda na janela explica o que fazer', async (ctx) => {
  respostas.bot_ultima_venda = {
    status: 200, body: { ok: false, erro: 'nenhuma venda do bot nos últimos 30 minutos' },
  };
  const [resp] = await mandar(ctx.webhook, update('/atacado'));
  assert.ok(resp.text.includes('nenhuma venda do bot nos últimos 30 minutos'), resp.text);
  assert.ok(resp.text.includes('cole as linhas de baixa embaixo'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
});

teste('/atacado cai pra unidades se a venda vier sem o campo itens', async (ctx) => {
  respostas.bot_ultima_venda = {
    status: 200, body: { ok: true, sale_id: '77', unidades: 6, quando: '14/09 16:31' },
  };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };
  const [resp] = await mandar(ctx.webhook, update('/atacado'));
  assert.ok(resp.text.includes('6 unidade(s)'), resp.text);
  assert.ok(!resp.text.includes('undefined'), resp.text);
});

teste('/atacado do Rodrigo é recusado sem ROD_USER_ID, e a recusa mostra o id dele', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/atacado', { from: FUNCIONARIO }));
  assert.ok(resp.text.includes('Só o dono e o Rodrigo'), resp.text);
  assert.ok(resp.text.includes(String(FUNCIONARIO)), `a recusa tem que mostrar o id: ${resp.text}`);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0);
});

teste('podeMarcarAtacado: dono sempre; outro só com ROD_USER_ID cadastrado', async (ctx) => {
  assert.strictEqual(ctx.mod.podeMarcarAtacado(DONO), true);
  assert.strictEqual(ctx.mod.podeMarcarAtacado(FUNCIONARIO), false);
});

teste('separarControleAtacado tira a palavra e sinaliza o controle', async (ctx) => {
  const f = ctx.mod.separarControleAtacado;
  assert.deepStrictEqual(f('/atacado\n-2 elfbar cherry'),
    { controle: true, linhas: ['-2 elfbar cherry'] });
  assert.deepStrictEqual(f('atacado\n-2 a\n-3 b'),
    { controle: true, linhas: ['-2 a', '-3 b'] });
  // Tudo na mesma linha também vale.
  assert.deepStrictEqual(f('/atacado -2 elfbar cherry'),
    { controle: true, linhas: ['-2 elfbar cherry'] });
  assert.deepStrictEqual(f('/atacado'), { controle: true, linhas: [] });
  // Não é controle:
  assert.deepStrictEqual(f('-2 elfbar cherry'), { controle: false, linhas: ['-2 elfbar cherry'] });
  assert.deepStrictEqual(f('/desatacado'), { controle: false, linhas: ['/desatacado'] });
  assert.deepStrictEqual(f('atacadao 30000'), { controle: false, linhas: ['atacadao 30000'] });
});

// /desatacado não pode ser engolido pelo roteamento do atacado.
teste('/desatacado não é confundido com cabeçalho de atacado', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/desatacado'));
  assert.ok(resp.text.includes('Não tenho marcação recente'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
});

teste('/desatacado avisa quando a RPC não existe no banco', async (ctx) => {
  respostas.bot_ultima_venda = ULTIMA_VENDA;
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false } };
  respostas.bot_desmarcar_atacado = { status: 404, body: { message: 'Could not find the function' } };

  await mandar(ctx.webhook, update('/atacado'));
  const [resp] = await mandar(ctx.webhook, update('/desatacado'));
  assert.ok(resp.text.includes('bot_desmarcar_atacado'), resp.text);
  assert.ok(resp.text.includes('falta rodar o SQL'), resp.text);
});

// Venda normal (sem a palavra) segue intocada por tudo isso.
teste('regressão: baixa normal não vira atacado nem chama nada de atacado', async (ctx) => {
  respostas.bot_movimentar_estoque = {
    status: 200, body: { resultados: [baixaOk({ saleId: '77', qty: 2 })] },
  };
  const [resp] = await mandar(ctx.webhook, update('-2 elfbar 30000 cherry'));
  assert.ok(resp.text.includes('Baixa registrada!'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ultima_venda').length, 0);
});

// --- Quebra varejo/atacado no extrato --------------------------------------

const COMISSAO_ATACADO = {
  ok: true, mes: '21/08 → 20/09', unidades_hoje: 12,
  unidades_mes: 812, unidades_varejo: 780, unidades_atacado: 32,
  taxa_atual: 2.65, valor_atacado: 2, comissao: 2131,
  faltam_para_proxima: 88, proxima_taxa: 3,
};

teste('/comissao mostra a quebra varejo + atacado', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: COMISSAO_ATACADO };
  const [resp] = await mandar(ctx.webhook, update('/comissao'));

  assert.ok(resp.text.includes('Unidades: *812* (780 varejo + 32 atacado)'), resp.text);
  assert.ok(resp.text.includes('Varejo: 780 × R$ 2,65 = R$ 2.067,00'), resp.text);
  assert.ok(resp.text.includes('Atacado: 32 × R$ 2,00 = R$ 64,00'), resp.text);
  assert.ok(resp.text.includes('💰 Comissão: *R$ 2.131,00*'), resp.text);
});

// O total exibido é o da RPC, não a soma feita aqui: quem decide é o banco.
teste('o total do extrato vem da RPC, mesmo se não bater com as parcelas', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ...COMISSAO_ATACADO, comissao: 9999 } };
  const [resp] = await mandar(ctx.webhook, update('/comissao'));
  assert.ok(resp.text.includes('R$ 9.999,00'), resp.text);
});

teste('ciclo sem atacado mantém o extrato de sempre', async (ctx) => {
  respostas.bot_comissao = {
    status: 200,
    body: {
      ok: true, mes: '21/08 → 20/09', unidades_hoje: 4, unidades_mes: 120,
      unidades_varejo: 120, unidades_atacado: 0, taxa_atual: 1.5,
      valor_atacado: 2, comissao: 180, faltam_para_proxima: 30, proxima_taxa: 2,
    },
  };
  const [resp] = await mandar(ctx.webhook, update('/comissao'));
  assert.ok(resp.text.includes('Acumulado: *120* produtos'), resp.text);
  assert.ok(!resp.text.includes('atacado'), `sem atacado no ciclo não polui o extrato: ${resp.text}`);
});

teste('fechamento mostra a quebra de atacado', async (ctx) => {
  const texto = ctx.mod.montarFechamentoTime(COMISSAO_ATACADO);
  assert.ok(texto.includes('Unidades: *812* (780 varejo + 32 atacado)'), texto);
  assert.ok(texto.includes('Atacado: 32 × R$ 2,00 = R$ 64,00'), texto);
  assert.ok(texto.includes('💰 Comissão do time: *R$ 2.131,00*'), texto);
});

// --- Comprovantes de pagamento --------------------------------------------
// Chegam no grupo de VENDAS, mas valor nenhum aparece lá: a leitura e o
// faturamento do dia vão pro grupo de faturamento. Em vendas, só dois avisos
// (repetido / não consegui ler) — e o de falha ao registrar.

const REGISTRO_OK = {
  status: 200,
  body: { ok: true, duplicado: false, total_dia: 450, qtd_dia: 3 },
};
const AVISO_DUPLICADO = '⚠️ Esse comprovante já foi registrado antes. Não dei baixa de novo.';
const AVISO_ILEGIVEL = '⚠️ Não consegui ler esse comprovante. Manda de novo, com a foto mais nítida.';

const noChat = (id) => enviadas.filter(e => String(e.chat_id) === String(id));
const noFaturamento = () => noChat(GRUPO_FATURAMENTO);
const emVendas = () => noChat(GRUPO_VENDAS);
// Nenhuma mensagem do grupo de vendas pode ter valor em dinheiro.
function vendasSemValor() {
  for (const m of emVendas()) assert.ok(!/R\$|total do dia|Faturamento de hoje/i.test(m.text), `valor vazou em vendas: ${m.text}`);
}
function updateArquivoDe(opts, from) {
  const u = updateArquivo(opts);
  u.message.from = from;
  return u;
}

teste('/stories com foto: manda o print pro banco, fica pendente e não mostra valor no grupo', async (ctx) => {
  respostas.bot_stories_registrar = { status: 200, body: { ok: true, id: 7, vendedor: 'Gabriel', valor: 15, pendentes: 1 } };
  const [resp] = await mandar(ctx.webhook, updateArquivoDe({ caption: '/stories story da promo' }, GABRIEL));
  const rpc = chamadas.filter(c => c.fn === 'bot_stories_registrar');
  assert.strictEqual(rpc.length, 1, 'deveria registrar o stories uma vez');
  assert.ok(rpc[0].body.p_imagem.startsWith('data:image/jpeg;base64,'), 'imagem em base64');
  assert.strictEqual(rpc[0].body.p_meta.legenda, 'story da promo');
  assert.strictEqual(rpc[0].body.p_meta.user_id, String(GABRIEL.id));
  assert.ok(resp.text.includes('Stories recebido, Gabriel'), resp.text);
  assert.strictEqual(chamadasGemini.length, 0, 'stories não é comprovante');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  vendasSemValor();
});

teste('/stories sem foto: explica como mandar e não grava nada', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/stories', { from: GABRIEL.id }));
  assert.ok(resp.text.includes('print do stories'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_stories_registrar').length, 0);
});

teste('/stories de Telegram sem vendedor: mostra o erro do banco', async (ctx) => {
  respostas.bot_stories_registrar = { status: 200, body: { ok: false, erro: 'Seu Telegram não está ligado a um vendedor. Mande /sou SeuNome.' } };
  const [resp] = await mandar(ctx.webhook, updateArquivoDe({ caption: '/stories' }, { id: 4242 }));
  assert.ok(resp.text.includes('/sou SeuNome'), resp.text);
});

teste('foto de comprovante: lida e registrada; leitura e total do dia só no faturamento', async (ctx) => {
  configComFaturamento();
  respostaGemini = {
    status: 200,
    body: geminiJson({
      valor: 150.0, codigo: 'E12345ABC', pago_em: '2026-09-15T16:42:00',
      pagador: 'Fulano', banco: 'Nubank', confianca: 'alta',
    }),
  };
  respostas.bot_comprovante_registrar = REGISTRO_OK;

  const [resp] = await mandar(ctx.webhook, updateArquivoDe({}, GABRIEL));

  // Leu a foto MAIOR (a pequena borra o valor).
  assert.strictEqual(chamadasGemini.length, 1, 'deveria chamar o Gemini uma vez');
  const partes = chamadasGemini[0].body.contents[0].parts;
  assert.ok(partes[0].text.includes('comprovante de pagamento brasileiro'), 'faltou o prompt');
  assert.strictEqual(partes[1].inline_data.mime_type, 'image/jpeg');
  assert.ok(partes[1].inline_data.data.length > 0, 'faltou a imagem em base64');

  const rpc = chamadas.filter(c => c.fn === 'bot_comprovante_registrar');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_valor, 150);
  assert.strictEqual(rpc[0].body.p_codigo, 'E12345ABC');
  assert.strictEqual(rpc[0].body.p_pagador, 'Fulano');
  assert.strictEqual(rpc[0].body.p_banco, 'Nubank');
  assert.strictEqual(rpc[0].body.p_arquivo_id, 'foto-grande');
  assert.strictEqual(rpc[0].body.p_bruto.codigo, 'E12345ABC', 'p_bruto tem que levar o JSON inteiro');
  assert.strictEqual(rpc[0].body.p_bruto.enviado_por.user_id, String(GABRIEL.id), 'p_bruto tem que dizer quem mandou o comprovante');

  assert.strictEqual(String(resp.chat_id), String(GRUPO_FATURAMENTO));
  assert.strictEqual(emVendas().length, 0, 'nada no grupo de vendas');
  assert.ok(resp.text.includes('💰 *Comprovante* · Gabriel Souza'), resp.text);
  assert.ok(resp.text.includes('Valor: *R$ 150,00*'), resp.text);
  assert.ok(resp.text.includes('Banco: Nubank · Pagador: Fulano'), resp.text);
  assert.ok(resp.text.includes('📊 Faturamento de hoje: *R$ 450,00* (3 comprovantes)'), resp.text);
});

teste('dois comprovantes seguidos: faturamento do dia sobe a cada um', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: false, total_dia: 150, qtd_dia: 1 } };
  const [um] = await mandar(ctx.webhook, updateArquivoDe({}, GABRIEL));
  respostaGemini = { status: 200, body: geminiJson({ valor: 89.9, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: false, total_dia: 239.9, qtd_dia: 2 } };
  const [dois] = await mandar(ctx.webhook, updateArquivoDe({}, GABRIEL));
  assert.ok(um.text.includes('Faturamento de hoje: *R$ 150,00* (1 comprovantes)'), um.text);
  assert.ok(dois.text.includes('Valor: *R$ 89,90*'), dois.text);
  assert.ok(dois.text.includes('Faturamento de hoje: *R$ 239,90* (2 comprovantes)'), dois.text);
  assert.strictEqual(noFaturamento().length, 2);
  assert.strictEqual(emVendas().length, 0);
});

teste('comprovante reenviado (mesmo código): só o aviso em vendas, nada no faturamento', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, codigo: 'E12345ABC', confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = {
    status: 200,
    body: { ok: true, duplicado: true, motivo: 'codigo', valor: 150, quando: '14/09 16:31' },
  };
  const [resp] = await mandar(ctx.webhook, updateArquivo());
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(resp.text, AVISO_DUPLICADO);
  assert.strictEqual(String(resp.chat_id), String(GRUPO_VENDAS));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0, 'não pode baixar nada');
  assert.strictEqual(enviadas.length, 1);
});

teste('mesmo valor repetido: registra, vendas fica quieto, faturamento avisa', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = {
    status: 200,
    body: { ok: true, duplicado: true, motivo: 'valor_repetido', valor: 150, quando: '16:20' },
  };
  respostas.bot_caixa_dia = { status: 200, body: { ok: true, comprovantes_total: 300, comprovantes_qtd: 2 } };
  const [resp] = await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(String(resp.chat_id), String(GRUPO_FATURAMENTO));
  assert.ok(resp.text.includes('Já entrou um comprovante de mesmo valor há pouco (16:20)'), resp.text);
  // A RPC não mandou o total: o bot pergunta ao caixa do dia.
  assert.ok(resp.text.includes('Faturamento de hoje: *R$ 300,00* (2 comprovantes)'), resp.text);
  assert.strictEqual(emVendas().length, 0);
});

teste('confiança baixa NÃO registra e pede pra reenviar, sem valor', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: null, confianca: 'baixa' }) };
  const [resp] = await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0,
    'sem confiança não pode registrar');
  assert.strictEqual(resp.text, AVISO_ILEGIVEL);
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(noFaturamento().length, 0, 'foto ilegível não mexe no faturamento');
});

// Valor com confiança baixa é o modelo dizendo que chutou.
teste('valor lido com confiança baixa também é recusado', async (ctx) => {
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'baixa' }) };
  const [resp] = await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  assert.strictEqual(resp.text, AVISO_ILEGIVEL);
});

teste('confiança média é aceita', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'media' }) };
  respostas.bot_comprovante_registrar = REGISTRO_OK;
  await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 1);
});

// Foto que não é comprovante: o modelo não acha valor, e o bot só não registra.
teste('imagem que não é comprovante: só o aviso de "não consegui ler"', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: null, confianca: 'baixa' }) };
  const [resp] = await mandar(ctx.webhook, updateArquivo());
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  assert.strictEqual(resp.text, AVISO_ILEGIVEL);
  assert.strictEqual(enviadas.length, 1);
});

teste('falha da API do Gemini não quebra o bot: pede pra reenviar', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 429, body: { error: { message: 'quota exceeded' } } };
  const [resp] = await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  assert.strictEqual(resp.text, AVISO_ILEGIVEL);

  // E o bot segue vivo depois.
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = REGISTRO_OK;
  const [depois] = await mandar(ctx.webhook, updateArquivo());
  assert.ok(depois.text.includes('Valor: *R$ 150,00*'), depois.text);
});

teste('resposta do modelo embrulhada em ```json ainda é lida', async (ctx) => {
  configComFaturamento();
  respostaGemini = {
    status: 200,
    body: { candidates: [{ content: { parts: [{ text: '```json\n{"valor": 99.9, "confianca": "alta"}\n```' }] } }] },
  };
  respostas.bot_comprovante_registrar = REGISTRO_OK;
  await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar')[0].body.p_valor, 99.9);
});

teste('resposta do modelo que não é JSON pede pra reenviar', async (ctx) => {
  respostaGemini = {
    status: 200,
    body: { candidates: [{ content: { parts: [{ text: 'não consegui ver direito' }] } }] },
  };
  const [resp] = await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  assert.strictEqual(resp.text, AVISO_ILEGIVEL);
});

teste('valor fora da faixa registra, mas avisa (no faturamento)', async (ctx) => {
  configComFaturamento();
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: false, total_dia: 2500, qtd_dia: 1 } };

  respostaGemini = { status: 200, body: geminiJson({ valor: 2500, confianca: 'alta' }) };
  const [alto] = await mandar(ctx.webhook, updateArquivo());
  assert.ok(alto.text.includes('valor fora do padrão'), alto.text);

  respostaGemini = { status: 200, body: geminiJson({ valor: 10, confianca: 'alta' }) };
  const [baixo] = await mandar(ctx.webhook, updateArquivo());
  assert.ok(baixo.text.includes('valor fora do padrão'), baixo.text);

  // Dentro da faixa não leva aviso nenhum.
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
  const [normal] = await mandar(ctx.webhook, updateArquivo());
  assert.ok(!normal.text.includes('fora do padrão'), normal.text);
  assert.strictEqual(emVendas().length, 0);
});

// Valor alto entra DIRETO: não existe confirmação no meio do caminho.
teste('valor alto é registrado na hora, sem perguntar nada', async (ctx) => {
  configComFaturamento();
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: false, total_dia: 3500, qtd_dia: 1 } };
  respostaGemini = { status: 200, body: geminiJson({ valor: 3500, confianca: 'alta' }) };

  const [resp] = await mandar(ctx.webhook, updateArquivo());
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 1);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar')[0].body.p_valor, 3500);
  assert.ok(resp.text.includes('Valor: *R$ 3.500,00*'), resp.text);
  assert.ok(!resp.text.includes('Confirma'), resp.text);
});

teste('PDF é aceito; sticker e vídeo são ignorados', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = REGISTRO_OK;

  await mandar(ctx.webhook, updateArquivo({ doc: 'application/pdf' }));
  assert.strictEqual(chamadasGemini[0].body.contents[0].parts[1].inline_data.mime_type, 'application/pdf');

  chamadas.length = 0; chamadasGemini.length = 0; enviadas.length = 0;
  await mandar(ctx.webhook, updateArquivo({ doc: 'video/mp4' }), { esperaResposta: false });
  assert.strictEqual(chamadasGemini.length, 0, 'vídeo não é comprovante');
  assert.strictEqual(enviadas.length, 0);
});

teste('sem o grupo de faturamento configurado: registra, só loga, nada volta pra vendas', async (ctx) => {
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = REGISTRO_OK;
  await mandar(ctx.webhook, updateArquivo(), { esperaResposta: false });
  await esperar(() => chamadas.some(c => c.fn === 'bot_comprovante_registrar'));
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 1);
  assert.strictEqual(enviadas.length, 0, JSON.stringify(enviadas));
});

teste('link pra mensagem original: supergrupo e grupo com @ sim; grupo comum não', async (ctx) => {
  assert.strictEqual(ctx.mod.linkMensagem({ message_id: 42, chat: { id: -1001234567890 } }), 'https://t.me/c/1234567890/42');
  assert.strictEqual(ctx.mod.linkMensagem({ message_id: 42, chat: { id: -100, username: 'vendas015' } }), 'https://t.me/vendas015/42');
  assert.strictEqual(ctx.mod.linkMensagem({ message_id: 42, chat: { id: -4938589018 } }), null);
  assert.strictEqual(ctx.mod.linkMensagem({ message_id: 42, chat: { id: -100 } }), null);
});

// O caso mais comum do dia a dia: a foto do comprovante vem com a baixa
// escrita na legenda. Vendas vê a baixa; faturamento vê a leitura com os itens.
function baixaParaComprovante() {
  return {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'baixa', model: 'Ignite 40000 Mix (V400Mix)',
        flavor: 'Grape Ice', qty: 1, stock_after: 1, sale_id: '77',
      }],
    },
  };
}

teste('foto COM legenda de baixa: baixa em vendas (sem valor), leitura com itens no faturamento', async (ctx) => {
  configComFaturamento();
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  respostaGemini = { status: 200, body: geminiJson({ valor: 165, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = {
    status: 200, body: { ok: true, duplicado: false, total_dia: 1250, qtd_dia: 9 },
  };

  await mandar(ctx.webhook, updateArquivoDe({ caption: '-1 ignite 40000 mix grape ice' }, GABRIEL));
  await esperar(() => noFaturamento().length > 0);

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 1);
  assert.strictEqual(chamadasGemini.length, 1, 'a imagem tem que ser lida também');

  assert.strictEqual(emVendas().length, 1, 'uma mensagem só no grupo de vendas');
  const t = emVendas()[0].text;
  assert.ok(t.includes('Baixa registrada'), t);
  assert.ok(t.includes('Ignite 40000 Mix (V400Mix) – Grape Ice'), t);
  assert.ok(t.includes('Estoque baixo'), t);
  vendasSemValor();

  const f = noFaturamento()[0].text;
  assert.ok(f.includes('Gabriel Souza'), f);
  assert.ok(f.includes('Valor: *R$ 165,00*'), f);
  assert.ok(f.includes('Itens: 1x Ignite 40000 Mix (V400Mix) – Grape Ice'), f);
  assert.ok(f.includes('Faturamento de hoje: *R$ 1.250,00* (9 comprovantes)'), f);
});

// Independência: a baixa é a parte que não pode falhar.
teste('falha ao ler a imagem NÃO impede a baixa', async (ctx) => {
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  respostaGemini = { status: 429, body: { error: { message: 'quota exceeded' } } };

  const [resp] = await mandar(ctx.webhook, updateArquivo({ caption: '-1 ignite 40000 mix grape ice' }));
  await new Promise(r => setTimeout(r, 200));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1,
    'a baixa tem que acontecer de qualquer jeito');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  assert.ok(resp.text.includes('Baixa registrada'), resp.text);
  assert.ok(resp.text.includes(AVISO_ILEGIVEL), resp.text);
});

// TRAVA: comprovante repetido com baixa na legenda não baixa NADA.
teste('comprovante repetido com legenda de baixa: nenhuma baixa feita', async (ctx) => {
  configComFaturamento();
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  respostaGemini = { status: 200, body: geminiJson({ valor: 165, codigo: 'E1', confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = {
    status: 200,
    body: { ok: true, duplicado: true, motivo: 'codigo', valor: 165, quando: '14/09 16:31' },
  };

  const [resp] = await mandar(ctx.webhook, updateArquivo({ caption: '-1 ignite 40000 mix grape ice' }));
  await new Promise(r => setTimeout(r, 200));

  assert.strictEqual(resp.text, AVISO_DUPLICADO);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0, 'não pode baixar nada');
  assert.strictEqual(enviadas.length, 1, 'nada no faturamento');
});

teste('repetido só por valor NÃO trava: baixa sai, vendas sem aviso, faturamento confere', async (ctx) => {
  configComFaturamento();
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  respostaGemini = { status: 200, body: geminiJson({ valor: 165, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = {
    status: 200, body: { ok: true, duplicado: true, motivo: 'valor_repetido', valor: 165, anterior_em: '05/10 14:02', total_dia: 330, qtd_dia: 2 },
  };
  await mandar(ctx.webhook, updateArquivo({ caption: '-1 ignite 40000 mix grape ice' }));
  await esperar(() => noFaturamento().length > 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1, 'a baixa tem que sair');
  const t = emVendas()[0].text;
  assert.ok(t.includes('Baixa registrada') && !t.includes('⚠️'), t);
  assert.ok(noFaturamento()[0].text.includes('mesmo valor há pouco (05/10 14:02)'), noFaturamento()[0].text);
});

teste('comprovante novo: registra ANTES e só então dá a baixa', async (ctx) => {
  configComFaturamento();
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  respostaGemini = { status: 200, body: geminiJson({ valor: 165, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: false, total_dia: 165, qtd_dia: 1 } };
  await mandar(ctx.webhook, updateArquivo({ caption: '-1 ignite 40000 mix grape ice' }));
  await esperar(() => noFaturamento().length > 0);
  const ordem = chamadas.map(c => c.fn).filter(f => f === 'bot_comprovante_registrar' || f === 'bot_movimentar_estoque');
  assert.deepStrictEqual(ordem, ['bot_comprovante_registrar', 'bot_movimentar_estoque']);
});

teste('baixa sem foto continua igual (nenhum comprovante envolvido)', async (ctx) => {
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  const [resp] = await mandar(ctx.webhook, update('-1 ignite 40000 mix grape ice'));
  assert.ok(resp.text.includes('Baixa registrada'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  assert.strictEqual(chamadasGemini.length, 0);
  assert.ok(!resp.text.includes('comprovante'), resp.text);
});

// --- ATACADO: legenda começando com /atacado também lê o comprovante -------

teste('foto com "/atacado" + itens na legenda: baixa, marca E registra o comprovante', async (ctx) => {
  configComFaturamento();
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [baixaOk()] } };
  respostas.bot_marcar_atacado = { status: 200, body: { ok: true, ja_marcada: false, sale_id: '77', unidades: 6 } };
  respostaGemini = { status: 200, body: geminiJson({ valor: 900, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: false, total_dia: 900, qtd_dia: 1 } };

  await mandar(ctx.webhook, updateArquivo({ caption: '/atacado\n-6 elfbar 30000 cherry' }));
  await esperar(() => noFaturamento().length > 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 1, 'o comprovante sumia aqui');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar')[0].body.p_valor, 900);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 1);
  assert.ok(noFaturamento()[0].text.includes('Valor: *R$ 900,00*'), noFaturamento()[0].text);
  vendasSemValor();
});

teste('foto com "/atacado" + itens e comprovante repetido: nada é baixado nem marcado', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [baixaOk()] } };
  respostaGemini = { status: 200, body: geminiJson({ valor: 900, codigo: 'E9', confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: true, motivo: 'codigo', quando: '04/10 18:10' } };
  const [resp] = await mandar(ctx.webhook, updateArquivo({ caption: '/atacado\n-6 elfbar 30000 cherry' }));
  assert.strictEqual(resp.text, AVISO_DUPLICADO);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
});

teste('foto com "/atacado" sozinho: corrige a venda anterior E registra o comprovante', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 900, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = { status: 200, body: { ok: true, duplicado: false, total_dia: 900, qtd_dia: 1 } };
  await mandar(ctx.webhook, updateArquivo({ caption: '/atacado' }));
  await esperar(() => noFaturamento().length > 0);
  assert.ok(noFaturamento()[0].text.includes('Valor: *R$ 900,00*'), JSON.stringify(enviadas));
  vendasSemValor();
});

teste('valor fora da faixa com legenda de baixa: aviso só no faturamento', async (ctx) => {
  configComFaturamento();
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  respostaGemini = { status: 200, body: geminiJson({ valor: 2500, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = {
    status: 200, body: { ok: true, duplicado: false, total_dia: 2500, qtd_dia: 1 },
  };

  await mandar(ctx.webhook, updateArquivo({ caption: '-1 ignite 40000 mix grape ice' }));
  await esperar(() => noFaturamento().length > 0);
  assert.ok(emVendas()[0].text.includes('Baixa registrada'), emVendas()[0].text);
  assert.ok(noFaturamento()[0].text.includes('valor fora do padrão'), noFaturamento()[0].text);
  vendasSemValor();
});

teste('texto de baixa SEM foto segue igual, sem tocar no Gemini', async (ctx) => {
  respostas.bot_movimentar_estoque = baixaParaComprovante();
  const [resp] = await mandar(ctx.webhook, update('-1 ignite 40000 mix grape ice'));
  assert.strictEqual(chamadasGemini.length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  assert.ok(resp.text.includes('Baixa registrada'), resp.text);
  assert.ok(!resp.text.includes('Comprovante'), resp.text);
});

// Legenda de COMANDO continua sendo comando puro: a foto é só anexo.
teste('foto com legenda de comando não vira comprovante', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [] } };
  const [resp] = await mandar(ctx.webhook, updateArquivo({ caption: '/caixa' }));
  assert.strictEqual(chamadasGemini.length, 0, 'comando não dispara leitura de imagem');
  // E o /caixa no grupo de vendas é recusado: caixa é do grupo de faturamento.
  assert.ok(resp.text.includes('grupo de faturamento'), resp.text);
  vendasSemValor();
});

// Linha barrada pela regra de grupo não pode levar a foto junto pro ralo.
teste('legenda barrada pela regra de grupo ainda registra o comprovante', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 165, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = {
    status: 200, body: { ok: true, duplicado: false, total_dia: 165, qtd_dia: 1 },
  };
  // "+" no grupo de VENDAS é barrado.
  await mandar(ctx.webhook, updateArquivo({ caption: '+1 ignite 40000 mix grape ice' }));
  await esperar(() => noFaturamento().length > 0);

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 1,
    'a foto não podia ser descartada junto com a linha barrada');
  assert.ok(noFaturamento()[0].text.includes('Valor: *R$ 165,00*'), noFaturamento()[0].text);
  vendasSemValor();
});

teste('foto no grupo de reposição não é tratada como comprovante', async (ctx) => {
  await mandar(ctx.webhook, updateArquivo({ chat: GRUPO_REPOSICAO }), { esperaResposta: false });
  assert.strictEqual(chamadasGemini.length, 0);
  assert.strictEqual(enviadas.length, 0);
});

teste('falha ao registrar: vendas pede pra reenviar (sem valor), faturamento recebe o detalhe', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 150, confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = { status: 404, body: { message: 'Could not find the function' } };
  await mandar(ctx.webhook, updateArquivo());
  await esperar(() => noFaturamento().length > 0);
  assert.strictEqual(emVendas()[0].text, '⚠️ Não consegui registrar esse comprovante. Manda de novo em instantes.');
  const f = noFaturamento()[0].text;
  assert.ok(f.includes('bot_comprovante_registrar') && f.includes('falta rodar o SQL'), f);
  assert.ok(f.includes('Não entrou no total do dia'), f);
});

teste('/idgrupo responde o id do chat, em qualquer chat', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/idgrupo', { from: FUNCIONARIO, chat: -1009998887776 }));
  assert.strictEqual(resp.text, '🆔 ID deste chat: `-1009998887776`');
});

teste('/caixa, /geral e /fechamento no grupo de vendas são recusados, sem valor', async (ctx) => {
  respostas.bot_caixa_dia = { status: 200, body: { ok: true, dia: '15/09', comprovantes_total: 450, comprovantes_qtd: 3 } };
  for (const c of ['/caixa', '/caixa corrigir', '/geral', '/fechamento']) {
    const [resp] = await mandar(ctx.webhook, update(c));
    assert.strictEqual(resp.text, '💰 Esse comando é no grupo de faturamento (ou no privado do dono).', c);
  }
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_dia' || c.fn === 'bot_comissao').length, 0);
});

// --- /caixa ----------------------------------------------------------------

const CAIXA_DIA = {
  ok: true, dia: '15/09', comprovantes_total: 450, comprovantes_qtd: 3, ticket_medio: 150,
  itens: [
    { hora: '16:42', valor: 150 },
    { hora: '17:03', valor: 89.9 },
    { hora: '18:20', valor: 210.1 },
  ],
};

teste('/caixa mostra o total recebido, o ticket médio e a lista', async (ctx) => {
  respostas.bot_caixa_dia = { status: 200, body: CAIXA_DIA };
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa'));
  assert.ok(resp.text.includes('CAIXA DE 15/09'), resp.text);
  assert.ok(resp.text.includes('Total recebido: *R$ 450,00*'), resp.text);
  assert.ok(resp.text.includes('3 comprovantes · ticket médio R$ 150,00'), resp.text);
  assert.ok(resp.text.includes('16:42 · R$ 150,00'), resp.text);
  assert.ok(resp.text.includes('17:03 · R$ 89,90'), resp.text);
});

// O motivo do ajuste: preço de tabela x venda negociada dava diferença falsa
// todo dia. A comparação não pode voltar por descuido.
teste('/caixa NÃO compara com as vendas do sistema', async (ctx) => {
  respostas.bot_caixa_dia = { status: 200, body: CAIXA_DIA };
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa'));
  assert.ok(!/Diferen[çc]a/i.test(resp.text), resp.text);
  assert.ok(!/Vendas registradas/i.test(resp.text), resp.text);
  assert.ok(!/dadas baixa/i.test(resp.text), resp.text);
});

teste('/caixa com mais de 15 comprovantes mostra só o resumo', async (ctx) => {
  const itens = [];
  for (let i = 0; i < 16; i++) itens.push({ hora: `1${i % 10}:00`, valor: 50 });
  respostas.bot_caixa_dia = {
    status: 200,
    body: { ok: true, dia: '15/09', comprovantes_total: 800, comprovantes_qtd: 16, ticket_medio: 50, itens },
  };
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa'));
  assert.ok(resp.text.includes('16 comprovantes · ticket médio R$ 50,00'), resp.text);
  assert.ok(!resp.text.includes('· R$ 50,00\n'), 'lista longa não pode virar parede de texto');
  assert.strictEqual(resp.text.split('\n').length, 3, resp.text);
});

teste('/caixa em dia sem comprovante diz isso, sem ticket médio zerado', async (ctx) => {
  respostas.bot_caixa_dia = {
    status: 200,
    body: { ok: true, dia: '15/09', comprovantes_total: 0, comprovantes_qtd: 0, ticket_medio: 0, itens: [] },
  };
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa'));
  assert.ok(resp.text.includes('Nenhum comprovante registrado'), resp.text);
  assert.ok(!resp.text.includes('ticket médio'), resp.text);
});

teste('/caixa 15/09 consulta o dia pedido', async (ctx) => {
  respostas.bot_caixa_dia = { status: 200, body: { ok: true, dia: '15/09', comprovantes_qtd: 0 } };
  await mandar(ctx.webhook, updateFat('/caixa 15/09'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_dia')[0].body.p_data, '2026-09-15');
});

teste('/caixa com data inválida mostra o uso', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa ontem'));
  assert.ok(resp.text.includes('Uso: /caixa'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_dia').length, 0);
});

teste('/caixa com a RPC fora do ar avisa em vez de calar', async (ctx) => {
  respostas.bot_caixa_dia = { status: 500, body: { message: 'boom' } };
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa'));
  assert.ok(resp.text.includes('Erro ao consultar o caixa'), resp.text);
  assert.ok(!resp.text.includes('boom'), resp.text);
});

teste('o resumo diário do grupo de vendas NÃO leva o caixa', async (ctx) => {
  respostas.bot_comissao = {
    status: 200,
    body: { ok: true, mes: '21/08 → 20/09', unidades_hoje: 4, unidades_mes: 120, taxa_atual: 1.5, comissao: 180 },
  };
  respostas.bot_caixa_dia = { status: 200, body: CAIXA_DIA };
  await ctx.mod.enviarResumoVendas();
  const noGrupo = enviadas.find(e => String(e.chat_id) === String(GRUPO_VENDAS));
  assert.ok(!noGrupo.text.includes('CAIXA'), noGrupo.text);
  assert.ok(!noGrupo.text.includes('Total recebido'), noGrupo.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_dia').length, 0);
});

// --- Dia da loja (vira às 3h) ---------------------------------------------

teste('dia da loja vira às 3h, não à meia-noite', async (ctx) => {
  const d = iso => ctx.mod.diaLojaISO(new Date(iso));
  assert.strictEqual(d('2026-10-01T01:00:00-03:00'), '2026-09-30', '1h do dia 1º ainda é setembro');
  assert.strictEqual(d('2026-10-01T02:59:59-03:00'), '2026-09-30');
  assert.strictEqual(d('2026-10-01T03:00:00-03:00'), '2026-10-01');
  assert.strictEqual(d('2026-09-30T23:59:00-03:00'), '2026-09-30');
  assert.strictEqual(ctx.mod.ontemISO('2026-10-01'), '2026-09-30');
  assert.strictEqual(ctx.mod.ontemISO('2027-03-01'), '2027-02-28');
  assert.strictEqual(ctx.mod.ontemISO('2027-01-01'), '2026-12-31');
});

teste('fechamento diário roda às 3h e pede os números do dia que acabou', async (ctx) => {
  assert.strictEqual(ctx.mod.CRON_RESUMO_VENDAS, '0 3 * * *');
  respostas.bot_comissao = { status: 200, body: {
    ok: true, mes: '01/10 → 31/10', fecha_hoje: true, unidades_mes: 100, unidades_hoje: 5, taxa_atual: 2, comissao: 200,
  } };
  respostas.bot_despesas_rod = { status: 200, body: { ok: true, total: 0, itens: [] } };
  respostas.bot_caixa_dia = { status: 200, body: { ok: true, dia: '31/10', comprovantes_qtd: 0 } };
  await ctx.mod.enviarResumoVendas('2026-10-31');

  assert.strictEqual(chamadas.find(c => c.fn === 'bot_comissao').body.p_mes, '2026-10-31');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_dia').length, 0, 'caixa não vai pro grupo de vendas');
  const msg = enviadas.find(e => String(e.chat_id) === String(GRUPO_VENDAS));
  assert.ok(msg.text.includes('31/10/2026'), msg.text);
  assert.ok(msg.text.includes('🔒 *FECHAMENTO DO PERÍODO 01/10 → 31/10*'), msg.text);
  assert.ok(!/Fixo|3\.200/.test(msg.text), msg.text);
  assert.ok(msg.text.includes('o novo período já começou'), msg.text);
});

// --- Grupo de faturamento --------------------------------------------------

const GRUPO_FATURAMENTO = -300;

// Config falsa com o grupo de faturamento já configurado.
function configComFaturamento(id = GRUPO_FATURAMENTO) {
  respostas.bot_config = (body) => body.p_key === 'telegram_grupo_faturamento'
    ? { status: 200, body: { ok: true, valor: String(id) } }
    : { status: 200, body: { ok: true, valor: '' } };
}

// Fim do mês CORRENTE (pelo dia da loja, que vira às 3h). Os fixtures
// abaixo representam "o mês que está rolando": com a data fixa em setembro,
// a partir de outubro eles passavam a ser lidos como mês fechado e os testes
// quebravam só por causa do calendário.
const FIM_MES_CORRENTE = (() => {
  const hoje = new Date(Date.now() - 3 * 3600e3).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const [a, m] = hoje.split('-').map(Number);
  return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10);
})();

const CAIXA_MES = {
  ok: true, mes: 'Setembro', de: '2026-09-01', ate: FIM_MES_CORRENTE,
  hoje: { total: 1470, qtd: 10 },
  mes_total: 24380, mes_qtd: 165, ticket: 147.76,
  media_dia: 1283.15, projecao: 38494.5,
  melhor_dia: { dia: '2026-09-12', total: 2140 },
  mes_anterior: 31200,
  dias: [
    { dia: '2026-09-01', total: 1240, qtd: 8 },
    { dia: '2026-09-02', total: 980, qtd: 6 },
    { dia: '2026-09-03', total: 0, qtd: 0 },
  ],
};

teste('/setgrupofaturamento grava a chave do grupo', async (ctx) => {
  respostas.bot_config_set = { status: 200, body: { ok: true } };
  const [resp] = await mandar(ctx.webhook, update('/setgrupofaturamento', { chat: GRUPO_FATURAMENTO }));

  const rpc = chamadas.filter(c => c.fn === 'bot_config_set');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_key, 'telegram_grupo_faturamento');
  assert.strictEqual(rpc[0].body.p_valor, String(GRUPO_FATURAMENTO));
  assert.ok(resp.text.includes('Grupo de faturamento definido'), resp.text);
});

teste('/setgrupofaturamento é recusado pro funcionário', async (ctx) => {
  await mandar(ctx.webhook, update('/setgrupofaturamento', { from: FUNCIONARIO }), { esperaResposta: false });
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_config_set').length, 0);
});

teste('/faturamento responde no grupo de faturamento', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES };

  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('FATURAMENTO'), resp.text);
  assert.ok(resp.text.includes('Hoje: *R$ 1.470,00* (10 pagamentos)'), resp.text);
  assert.ok(resp.text.includes('Total: *R$ 24.380,00*'), resp.text);
  assert.ok(resp.text.includes('Média por dia: R$ 1.283,15'), resp.text);
  assert.ok(resp.text.includes('Melhor dia: 12/09 com R$ 2.140,00'), resp.text);
  assert.ok(resp.text.includes('Projeção do mês: R$ 38.494,50'), resp.text);
  assert.ok(resp.text.includes('Mês passado fechou em R$ 31.200,00'), resp.text);
  assert.ok(resp.text.includes('📈 acima do mês passado'), resp.text);
});

teste('refMesPedido: mês passado = último dia; mês atual = sem data', async (ctx) => {
  assert.strictEqual(ctx.mod.refMesPedido('2026-09-01', '2026-10-06'), '2026-09-30');
  assert.strictEqual(ctx.mod.refMesPedido('2026-02-01', '2026-10-06'), '2026-02-28');
  assert.strictEqual(ctx.mod.refMesPedido('2026-12-01', '2027-01-03'), '2026-12-31');
  assert.strictEqual(ctx.mod.refMesPedido('2026-10-01', '2026-10-06'), null);
  // 1h do dia 1º ainda é o dia da loja anterior: o mês "atual" é o que acabou.
  assert.strictEqual(ctx.mod.refMesPedido('2026-09-01', '2026-09-30'), null);
  assert.strictEqual(ctx.mod.refMesPedido(null), null);
});

teste('/faturamento 09/2026 pede setembro inteiro e mostra a média do período medido', async (ctx) => {
  configComFaturamento();
  // Setembro com registro desde 15/09: 16 dias com comprovante.
  respostas.bot_caixa_mes = { status: 200, body: {
    ok: true, mes: 'Setembro', parcial: true,
    de: '2026-09-15', ate: '2026-09-30', mes_de: '2026-09-01', mes_ate: '2026-09-30',
    dias_contados: 16, primeiro_registro: '2026-09-15',
    hoje: { total: 0, qtd: 0 }, mes_total: 32000, mes_qtd: 210, media_dia: 2000,
    melhor_dia: { dia: '2026-09-20', total: 3500 }, mes_anterior: 0, dias: [],
  } };
  const [resp] = await mandar(ctx.webhook, update('/faturamento 09/2026', { chat: GRUPO_FATURAMENTO }));
  // Antes ia '2026-09-01' e a RPC contava só o dia 1º.
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_caixa_mes').body.p_ref, '2026-09-30');
  assert.ok(resp.text.includes('Período medido: 15/09 a 30/09* (16 dias)'), resp.text);
  assert.ok(resp.text.includes('Total: *R$ 32.000,00*'), resp.text);
  assert.ok(resp.text.includes('Média por dia: R$ 2.000,00'), resp.text); // 32.000 ÷ 16
  assert.ok(!resp.text.includes('Hoje:'), resp.text);
  assert.ok(!resp.text.includes('Projeção'), resp.text);
});

teste('/faturamento do mês atual com MM/AAAA vai sem data, como o normal', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES };
  const [a, m] = ctx.mod.hojeISO().split('-');
  await mandar(ctx.webhook, update(`/faturamento ${m}/${a}`, { chat: GRUPO_FATURAMENTO }));
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_caixa_mes').body.p_ref, undefined);
});

// O ponto do grupo: faturamento não pode vazar pro grupo de vendas.
teste('/faturamento é recusado no grupo de VENDAS', async (ctx) => {
  configComFaturamento();
  const [resp] = await mandar(ctx.webhook, update('/faturamento'));
  assert.ok(resp.text.includes('grupo de faturamento'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_mes').length, 0);
});

// Sem a chave configurada vale SÓ o privado do dono — ao contrário dos
// pedidos, que valem em qualquer lugar enquanto não são configurados.
teste('sem grupo configurado, /faturamento só responde no privado do dono', async (ctx) => {
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES };

  const [noGrupo] = await mandar(ctx.webhook, update('/faturamento'));
  assert.ok(noGrupo.text.includes('grupo de faturamento'), noGrupo.text);

  const [noPrivado] = await mandar(ctx.webhook, update('/faturamento', { chat: DONO, tipo: 'private' }));
  assert.ok(noPrivado.text.includes('FATURAMENTO'), noPrivado.text);
});

teste('projeção abaixo do mês passado vira seta pra baixo', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: { ...CAIXA_MES, projecao: 28000 } };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('📉 abaixo do mês passado'), resp.text);
});

teste('mês anterior zerado não vira linha nenhuma', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: { ...CAIXA_MES, mes_anterior: 0 } };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(!resp.text.includes('Mês passado'), resp.text);
  assert.ok(!resp.text.includes('📈'), resp.text);
  assert.ok(!resp.text.includes('📉'), resp.text);
});

teste('/faturamento 08/2026 consulta o mês pedido', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = {
    status: 200,
    body: { ...CAIXA_MES, mes: 'Agosto', de: '2026-08-01', ate: '2026-08-31', mes_total: 31200 },
  };
  const [resp] = await mandar(ctx.webhook, update('/faturamento 08/2026', { chat: GRUPO_FATURAMENTO }));
  // Mês que já acabou: o ÚLTIMO dia (a RPC conta os dias até p_ref).
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_mes')[0].body.p_ref, '2026-08-31');
  // Mês fechado: "hoje" e "projeção" não fazem sentido.
  assert.ok(!resp.text.includes('Hoje:'), resp.text);
  assert.ok(!resp.text.includes('Projeção'), resp.text);
  assert.ok(resp.text.includes('Total: *R$ 31.200,00*'), resp.text);
});

teste('/faturamento com argumento inválido mostra o uso', async (ctx) => {
  configComFaturamento();
  const [resp] = await mandar(ctx.webhook, update('/faturamento agosto', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('Uso: /faturamento'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_mes').length, 0);
});

teste('/relatorio mes lista dia a dia, com os dias sem movimento', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES };
  const [resp] = await mandar(ctx.webhook, update('/relatorio mes', { chat: GRUPO_FATURAMENTO }));

  assert.ok(resp.text.includes('SETEMBRO · dia a dia'), resp.text);
  assert.ok(resp.text.includes('01/09 · R$ 1.240,00 (8)'), resp.text);
  assert.ok(resp.text.includes('03/09 · — sem movimento'), resp.text);
  assert.ok(resp.text.includes('Total: R$ 24.380,00 · 165 pagamentos'), resp.text);
});

// /relatorio sem argumento continua sendo o de ESTOQUE, em qualquer grupo.
teste('/relatorio sozinho continua sendo o relatório de estoque', async (ctx) => {
  configComFaturamento();
  respostas.bot_ler_estoque = { status: 200, body: [] };
  const [resp] = await mandar(ctx.webhook, update('/relatorio'));
  assert.ok(resp.text.includes('Relatório de estoque'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_mes').length, 0);
});

teste('/relatorio mes é recusado fora do grupo de faturamento', async (ctx) => {
  configComFaturamento();
  const [resp] = await mandar(ctx.webhook, update('/relatorio mes'));
  assert.ok(resp.text.includes('grupo de faturamento'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_caixa_mes').length, 0);
});

teste('mês longo quebra em várias mensagens', async (ctx) => {
  configComFaturamento();
  const dias = [];
  for (let i = 1; i <= 31; i++) {
    dias.push({ dia: `2026-09-${String(i).padStart(2, '0')}`, total: 1234.56, qtd: 9 });
  }
  respostas.bot_caixa_mes = { status: 200, body: { ...CAIXA_MES, dias } };

  const partes = await ctx.mod.textosFaturamentoDetalhe(null);
  for (const p of partes) assert.ok(p.length <= 4096, `passou de 4096: ${p.length}`);
  const juntas = partes.join('\n');
  assert.ok(juntas.includes('01/09'), juntas.slice(0, 200));
  assert.ok(juntas.includes('31/09'), 'faltou o último dia');
});

teste('RPC de faturamento ausente diz qual SQL falta', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 404, body: { message: 'Could not find the function' } };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('bot_caixa_mes'), resp.text);
  assert.ok(resp.text.includes('falta rodar o SQL'), resp.text);
});

teste('o resumo das 3h vai SÓ pro grupo de faturamento', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES };
  await ctx.mod.enviarFaturamentoDiario();

  assert.strictEqual(enviadas.length, 1, `devia ser uma mensagem só: ${JSON.stringify(enviadas)}`);
  assert.strictEqual(String(enviadas[0].chat_id), String(GRUPO_FATURAMENTO));
  assert.ok(enviadas[0].text.includes('FATURAMENTO'), enviadas[0].text);
  // Nunca no grupo de vendas.
  assert.ok(!enviadas.some(e => String(e.chat_id) === String(GRUPO_VENDAS)));
});

teste('sem grupo configurado, o resumo automático não manda nada', async (ctx) => {
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES };
  await ctx.mod.enviarFaturamentoDiario();
  assert.strictEqual(enviadas.length, 0, `não tem pra onde mandar: ${JSON.stringify(enviadas)}`);
});

teste('o resumo de faturamento é agendado às 3h de Brasília', async (ctx) => {
  assert.strictEqual(ctx.mod.CRON_FATURAMENTO, '0 3 * * *');
});

// Às 3h o dia novo já começou: o resumo fecha o dia que ACABOU, com o total
// dele tirado do dia a dia da RPC (o "hoje" da RPC seria o dia que mal começou).
const CAIXA_MES_OUTUBRO = {
  ok: true, mes: 'Outubro', de: '2026-10-01', ate: '2026-10-31', mes_de: '2026-10-01', mes_ate: '2026-10-31',
  hoje: { total: 0, qtd: 0 },
  mes_total: 30000, mes_qtd: 200, media_dia: 1000, projecao: 31000,
  melhor_dia: { dia: '2026-10-12', total: 2500 },
  mes_anterior: 28000,
  dias: [
    { dia: '2026-10-14', total: 900, qtd: 7 },
    { dia: '2026-10-15', total: 1350, qtd: 11 },
  ],
};

teste('resumo das 3h no meio do mês: fecha o dia anterior e pede o mês dele', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES_OUTUBRO };
  await ctx.mod.enviarFaturamentoDiario('2026-10-15');
  // p_ref = o dia que ACABOU (date puro): é o que acerta média e projeção às 3h.
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_caixa_mes').body.p_ref, '2026-10-15');
  const t = enviadas[0].text;
  assert.ok(t.startsWith('💰 *FATURAMENTO · 15/10*\nNo dia: *R$ 1.350,00* (11 pagamentos)'), t);
  assert.ok(t.includes('Outubro até agora'), t);
  assert.ok(t.includes('Projeção do mês: R$ 31.000,00'), t);
  assert.ok(!t.includes('Hoje:'), 'às 3h o "hoje" é o dia que mal começou');
});

teste('resumo das 3h do último dia: dia e mês fechados', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: { ...CAIXA_MES_OUTUBRO, dias: [{ dia: '2026-10-31', total: 2000, qtd: 15 }] } };
  await ctx.mod.enviarFaturamentoDiario('2026-10-31');
  const t = enviadas[0].text;
  assert.ok(t.startsWith('💰 *FATURAMENTO · 31/10*\nNo dia: *R$ 2.000,00* (15 pagamentos)'), t);
  assert.ok(t.includes('📅 *Outubro fechado*'), t);
  assert.ok(t.includes('Total: *R$ 30.000,00*'), t);
  assert.ok(!t.includes('Projeção'), 'mês fechado não projeta');
  assert.ok(t.includes('📈 acima do mês passado'), t);
});

// --- Período parcial (registro começou depois do dia 1) --------------------

const CAIXA_MES_PARCIAL = {
  ok: true, mes: 'Setembro', parcial: true,
  de: '2026-09-10', ate: '2026-09-20',
  mes_de: '2026-09-01', mes_ate: FIM_MES_CORRENTE,
  dias_contados: 11, primeiro_registro: '2026-09-10',
  hoje: { total: 1470, qtd: 10 },
  mes_total: 19887.91, mes_qtd: 109, media_dia: 1807.99,
  projecao: null,
  melhor_dia: { dia: '2026-09-18', total: 8969.49 },
  mes_anterior: 31200,
  dias: [
    { dia: '2026-09-10', total: 1240, qtd: 8 },
    { dia: '2026-09-11', total: 980, qtd: 6 },
  ],
};

teste('/faturamento parcial diz o período medido e omite a projeção', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES_PARCIAL };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));

  assert.ok(resp.text.includes('Período medido: 10/09 a 20/09* (11 dias)'), resp.text);
  assert.ok(resp.text.includes('Total: *R$ 19.887,91* (109 pagamentos)'), resp.text);
  assert.ok(resp.text.includes('Média por dia: R$ 1.807,99'), resp.text);
  assert.ok(resp.text.includes('Melhor dia: 18/09 com R$ 8.969,49'), resp.text);
  assert.ok(resp.text.includes('Começamos a registrar os comprovantes em 10/09'), resp.text);

  // O que NÃO pode aparecer: projeção sem mês inteiro, e "Setembro até agora"
  // em cima de um recorte de 11 dias.
  assert.ok(!resp.text.includes('Projeção'), resp.text);
  assert.ok(!resp.text.includes('até agora'), resp.text);
});

// 11 dias contra um mês fechado daria "abaixo" sempre, sem a loja ter vendido
// menos — é o mesmo problema da comparação que saiu do /caixa.
teste('período parcial não ganha seta de comparação com o mês passado', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES_PARCIAL };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(!resp.text.includes('📉'), resp.text);
  assert.ok(!resp.text.includes('📈'), resp.text);
  // O número do mês passado continua ali, como informação.
  assert.ok(resp.text.includes('Mês passado fechou em R$ 31.200,00'), resp.text);
});

teste('parcial mantém a linha de hoje', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES_PARCIAL };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('Hoje: *R$ 1.470,00* (10 pagamentos)'), resp.text);
});

teste('mês completo (parcial=false) mantém o formato com projeção', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = {
    status: 200,
    body: { ...CAIXA_MES, parcial: false, mes_de: '2026-09-01', mes_ate: FIM_MES_CORRENTE },
  };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('Setembro até agora'), resp.text);
  assert.ok(resp.text.includes('Projeção do mês: R$ 38.494,50'), resp.text);
  assert.ok(resp.text.includes('📈 acima do mês passado'), resp.text);
  assert.ok(!resp.text.includes('Período medido'), resp.text);
  assert.ok(!resp.text.includes('Começamos a registrar'), resp.text);
});

teste('/relatorio mes parcial diz o período real no cabeçalho', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = { status: 200, body: CAIXA_MES_PARCIAL };
  const [resp] = await mandar(ctx.webhook, update('/relatorio mes', { chat: GRUPO_FATURAMENTO }));

  assert.ok(resp.text.includes('Período medido: 10/09 a 20/09* (11 dias) · dia a dia'), resp.text);
  assert.ok(!resp.text.includes('SETEMBRO · dia a dia'), resp.text);
  assert.ok(resp.text.includes('10/09 · R$ 1.240,00 (8)'), resp.text);
  assert.ok(resp.text.includes('Total: R$ 19.887,91 · 109 pagamentos'), resp.text);
  assert.ok(resp.text.includes('Começamos a registrar os comprovantes em 10/09'), resp.text);
});

// mes_ate é o mês CALENDÁRIO; `ate` virou o fim do período medido. Trocar os
// dois faria um mês corrente parcial ser lido como mês passado (sem "hoje").
teste('mês corrente parcial não é confundido com mês fechado', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = {
    status: 200,
    body: { ...CAIXA_MES_PARCIAL, ate: '2026-09-18' },
  };
  const [resp] = await mandar(ctx.webhook, update('/faturamento', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('Hoje:'), `mês corrente tem que mostrar o hoje: ${resp.text}`);
});

teste('mês passado fechado continua sem "hoje" nem projeção', async (ctx) => {
  configComFaturamento();
  respostas.bot_caixa_mes = {
    status: 200,
    body: {
      ...CAIXA_MES, mes: 'Agosto', parcial: false,
      de: '2026-08-01', ate: '2026-08-31', mes_de: '2026-08-01', mes_ate: '2026-08-31',
      mes_total: 31200,
    },
  };
  const [resp] = await mandar(ctx.webhook, update('/faturamento 08/2026', { chat: GRUPO_FATURAMENTO }));
  assert.ok(!resp.text.includes('Hoje:'), resp.text);
  assert.ok(!resp.text.includes('Projeção'), resp.text);
  assert.ok(resp.text.includes('Total: *R$ 31.200,00*'), resp.text);
});

// --- /caixa corrigir · apagar · valor --------------------------------------

const LISTA_HOJE = {
  status: 200,
  body: {
    ok: true, dia: 'hoje', comprovantes_total: 3675, comprovantes_qtd: 2,
    itens: [
      { id: 'c-1', hora: '10:14', valor: 175 },
      { id: 'c-2', hora: '11:32', valor: 3500 },
    ],
  },
};

teste('/caixa corrigir lista os comprovantes numerados', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  assert.ok(resp.text.includes('COMPROVANTES DE HOJE'), resp.text);
  assert.ok(resp.text.includes('1 · 10:14 · R$ 175,00'), resp.text);
  assert.ok(resp.text.includes('2 · 11:32 · R$ 3.500,00'), resp.text);
  assert.ok(resp.text.includes('/caixa apagar'), resp.text);
  assert.ok(resp.text.includes('/caixa valor'), resp.text);
});

// O ponto da tarefa: agir pelo ID da lista, nunca por valor nem "o último".
teste('/caixa apagar 2 apaga PELO ID do item 2', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  respostas.bot_comprovante_apagar = { status: 200, body: { ok: true } };

  await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa apagar 2'));

  const rpc = chamadas.filter(c => c.fn === 'bot_comprovante_apagar');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_id, 'c-2', 'tem que mandar o id, não a posição');
  assert.ok(resp.text.includes('Apagado'), resp.text);
  assert.ok(resp.text.includes('Novo total do dia'), resp.text);
});

teste('/caixa valor 2 235 corrige pelo id e mostra o novo total', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  respostas.bot_comprovante_valor = { status: 200, body: { ok: true, valor_anterior: 3500 } };

  await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa valor 2 235'));

  const rpc = chamadas.filter(c => c.fn === 'bot_comprovante_valor');
  assert.strictEqual(rpc[0].body.p_id, 'c-2');
  assert.strictEqual(rpc[0].body.p_valor, 235);
  assert.ok(resp.text.includes('Corrigido'), resp.text);
  assert.ok(resp.text.includes('R$ 235,00'), resp.text);
});

teste('/caixa valor aceita vírgula e centavos', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  respostas.bot_comprovante_valor = { status: 200, body: { ok: true } };
  await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  await mandar(ctx.webhook, updateFat('/caixa valor 1 235,50'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_valor')[0].body.p_valor, 235.5);
});

teste('/caixa apagar sem a lista aberta manda abrir primeiro', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa apagar 2'));
  assert.ok(resp.text.includes('/caixa corrigir'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_apagar').length, 0);
});

teste('/caixa apagar com número fora da lista avisa', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa apagar 9'));
  assert.ok(resp.text.includes('Não existe o número 9'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_apagar').length, 0);
});

// Depois de apagar, as posições mudaram: a lista velha não pode continuar
// valendo, senão o próximo "apagar 2" acerta outro comprovante.
teste('depois de apagar, a lista velha é descartada', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  respostas.bot_comprovante_apagar = { status: 200, body: { ok: true } };
  await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  await mandar(ctx.webhook, updateFat('/caixa apagar 1'));

  chamadas.length = 0;
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa apagar 1'));
  assert.ok(resp.text.includes('/caixa corrigir'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_apagar').length, 0);
});

teste('/caixa corrigir 15/09 mexe em outro dia', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  respostas.bot_comprovante_apagar = { status: 200, body: { ok: true } };
  await mandar(ctx.webhook, updateFat('/caixa corrigir 15/09'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovantes_dia')[0].body.p_data, '2026-09-15');

  await mandar(ctx.webhook, updateFat('/caixa apagar 1'));
  // O total conferido depois tem que ser o do MESMO dia, não o de hoje.
  const consultas = chamadas.filter(c => c.fn === 'bot_comprovantes_dia');
  assert.strictEqual(consultas[consultas.length - 1].body.p_data, '2026-09-15');
});

teste('/caixa apagar do funcionário é recusado', async (ctx) => {
  respostas.bot_comprovantes_dia = LISTA_HOJE;
  await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa apagar 1', { from: FUNCIONARIO }));
  assert.ok(resp.text.includes('Só o dono e o Rodrigo'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_apagar').length, 0);
});

teste('/caixa corrigir em dia sem comprovante não abre lista', async (ctx) => {
  respostas.bot_comprovantes_dia = { status: 200, body: { ok: true, dia: 'hoje', itens: [] } };
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa corrigir'));
  assert.ok(resp.text.includes('Nenhum comprovante registrado'), resp.text);

  const [depois] = await mandar(ctx.webhook, updateFat('/caixa apagar 1'));
  assert.ok(depois.text.includes('/caixa corrigir'), depois.text);
});

teste('/caixa sem argumento continua sendo o resumo do dia', async (ctx) => {
  respostas.bot_caixa_dia = { status: 200, body: CAIXA_DIA };
  const [resp] = await mandar(ctx.webhook, updateFat('/caixa'));
  assert.ok(resp.text.includes('Total recebido'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovantes_dia').length, 0);
});

const GRUPO_PEDIDOS = -400;

function configComPedidos(id = GRUPO_PEDIDOS) {
  respostas.bot_config = (body) => body.p_key === 'telegram_grupo_pedidos'
    ? { status: 200, body: { ok: true, valor: String(id) } }
    : { status: 200, body: { ok: true, valor: '' } };
}

// --- /pedido (3 partes: Estoque 2, fornecedor, ninguém tem) ------------------

const ID_RODADA = '11111111-2222-3333-4444-555555555555';
const REPOSICAO_OK = {
  ok: true, id: ID_RODADA, semanas: 4,
  lista: { id: 'l1', importada_em: new Date().toISOString(), dias: 1, itens: 50, ligados: 40 },
  buscar: [{ flavor_id: 'f1', modelo: 'Ignite V400', sabor: 'Ice Menthol', qtd: 2, estoque: 0, estoque2: 15, vendas: 20 }],
  pedir: [
    { flavor_id: 'f2', modelo: 'Ignite 5500 (V55)', sabor: 'Strawberry Ice', qtd: 2, estoque: 0, vendas: 12 },
    { flavor_id: 'f3', modelo: 'Ignite 5500 (V55)', sabor: 'Grape Ice', qtd: 1, estoque: 1, vendas: 9 },
  ],
  ninguem: [{ flavor_id: 'f4', modelo: 'ELFBAR 30000', sabor: 'Cherry Cola', qtd: 2, estoque: 0, vendas: 4,
              sugestao: { flavor_id: 'f5', sabor: 'Cherry Ice', vendas: 5, onde: 'Estoque 2' } }],
  mensagem: 'Boa tarde! Pedido 015:\n\nIgnite 5500 (V55)\n2 Strawberry Ice\n1 Grape Ice\n\nTotal: 3 unidades',
};

// Espera o bot terminar de mandar todas as partes.
async function mandarTudo(webhook, upd) {
  const antes = enviadas.length;
  await mandar(webhook, upd);
  let n = -1;
  while (n !== enviadas.length) { n = enviadas.length; await new Promise(r => setTimeout(r, 120)); }
  return enviadas.slice(antes);
}

teste('/pedido manda as 3 partes, com os botões certos', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 200, body: REPOSICAO_OK };
  const msgs = await mandarTudo(ctx.webhook, update('/pedido', { nome: 'Lucas' }));
  const texto = msgs.map(m => m.text).join('\n---\n');
  assert.ok(texto.includes('Buscar no Estoque 2: *2 un*'), texto);
  assert.ok(texto.includes('Pedir: *3 un*'), texto);

  const buscar = msgs.find(m => m.text.includes('*Buscar no Estoque 2*'));
  assert.ok(buscar.text.includes('2 Ice Menthol'), buscar.text);
  assert.deepStrictEqual(buscar.reply_markup.inline_keyboard[0][0], { text: '✅ Confirmar que levou', callback_data: `rp:l:${ID_RODADA}` });

  const forn = msgs.find(m => m.text.includes('*Pedido ao fornecedor*'));
  assert.ok(forn.text.includes('Boa tarde! Pedido 015:'), forn.text);
  assert.ok(forn.text.includes('Total: 3 unidades'), forn.text);
  const [copiar, feito] = forn.reply_markup.inline_keyboard[0];
  assert.deepStrictEqual(copiar, { text: '📋 Copiar', copy_text: { text: REPOSICAO_OK.mensagem } });
  assert.deepStrictEqual(feito, { text: '✅ Pedido feito', callback_data: `rp:f:${ID_RODADA}` });

  const ninguem = msgs.find(m => m.text.includes('*Ninguém tem*'));
  assert.ok(ninguem.text.includes('Cherry Cola'), ninguem.text);
  assert.ok(ninguem.text.includes('leve *Cherry Ice*'), ninguem.text);
  assert.ok(ninguem.text.includes('Estoque 2'), ninguem.text);

  const b = chamadas.find(c => c.fn === 'bot_reposicao_criar').body;
  assert.strictEqual(b.p_semanas, 4);
  assert.strictEqual(b.p_por, 'Lucas');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('/pedido avisa quando a lista do fornecedor tem mais de 3 dias', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 200, body: { ...REPOSICAO_OK, lista: { ...REPOSICAO_OK.lista, dias: 5 } } };
  const msgs = await mandarTudo(ctx.webhook, update('/pedido'));
  assert.ok(msgs[0].text.includes('A lista do fornecedor tem 5 dias'), msgs[0].text);
});

teste('/pedido com lista de 3 dias não avisa', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 200, body: { ...REPOSICAO_OK, lista: { ...REPOSICAO_OK.lista, dias: 3 } } };
  const msgs = await mandarTudo(ctx.webhook, update('/pedido'));
  assert.ok(!msgs[0].text.includes('dias (de'), msgs[0].text);
});

teste('/pedido sem lista do fornecedor avisa', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 200, body: { ...REPOSICAO_OK, lista: null } };
  const msgs = await mandarTudo(ctx.webhook, update('/pedido'));
  assert.ok(msgs[0].text.includes('Nenhuma lista do fornecedor'), msgs[0].text);
});

teste('/pedido com mensagem longa usa botão de copiar por callback', async (ctx) => {
  const longa = 'Boa tarde! Pedido 015:\n\n' + 'Modelo\n'.repeat(1) + Array.from({ length: 40 }, (_, i) => `2 Sabor ${i}`).join('\n') + '\n\nTotal: 80 unidades';
  respostas.bot_reposicao_criar = { status: 200, body: { ...REPOSICAO_OK, mensagem: longa } };
  const msgs = await mandarTudo(ctx.webhook, update('/pedido'));
  const forn = msgs.find(m => m.reply_markup && m.reply_markup.inline_keyboard[0].some(b => b.text === '✅ Pedido feito'));
  assert.deepStrictEqual(forn.reply_markup.inline_keyboard[0][0], { text: '📋 Copiar', callback_data: `rp:c:${ID_RODADA}` });
});

teste('/pedido sem nada no Estoque 2 diz isso e não põe botão de levar', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 200, body: { ...REPOSICAO_OK, buscar: [] } };
  const msgs = await mandarTudo(ctx.webhook, update('/pedido'));
  assert.ok(msgs.some(m => m.text.includes('o Estoque 2 não tem nenhum dos que faltam')));
  assert.ok(!msgs.some(m => m.reply_markup && JSON.stringify(m.reply_markup).includes('rp:l:')));
});

teste('/pedido detalhe mostra estoque e vendas e passa as semanas', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 200, body: REPOSICAO_OK };
  const msgs = await mandarTudo(ctx.webhook, update('/pedido detalhe 15000 8'));
  assert.ok(msgs.some(m => m.text.includes('_(tem 0 · vendeu 20)_')), msgs.map(m => m.text).join('\n'));
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_reposicao_criar').body.p_semanas, 8);
});

teste('RPC de reposição ausente diz qual SQL falta', async (ctx) => {
  respostas.bot_reposicao_criar = { status: 404, body: { message: 'Could not find the function' } };
  const [resp] = await mandar(ctx.webhook, update('/pedido'));
  assert.ok(resp.text.includes('bot_reposicao_criar'), resp.text);
  assert.ok(resp.text.includes('falta rodar o SQL'), resp.text);
});

// --- Botões do /pedido -------------------------------------------------------

function callback(data, { chat = GRUPO_PEDIDOS, from = DONO, nome = 'Lucas', teclado } = {}) {
  return {
    update_id: updateId++,
    callback_query: {
      id: `cb${updateId}`, data, from: { id: from, first_name: nome },
      message: { message_id: 900, chat: { id: chat, type: 'group' }, reply_markup: teclado ? { inline_keyboard: teclado } : undefined },
    },
  };
}
async function mandarCallback(webhook, upd) {
  await fetch(webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(upd) });
  let n = -1;
  while (n !== chamadasTelegram.length) { n = chamadasTelegram.length; await new Promise(r => setTimeout(r, 120)); }
}

teste('"Confirmar que levou" transfere, tira o botão e mostra os saldos', async (ctx) => {
  configComPedidos();
  respostas.bot_reposicao_levou = { status: 200, body: { ok: true, levados: [{ modelo: 'Ignite V400', sabor: 'Ice Menthol', qtd: 2, loja: 2, estoque2: 13 }], falhou: [] } };
  await mandarCallback(ctx.webhook, callback(`rp:l:${ID_RODADA}`));
  const b = chamadas.find(c => c.fn === 'bot_reposicao_levou').body;
  assert.strictEqual(b.p_id, ID_RODADA);
  assert.strictEqual(b.p_por, 'Lucas');
  assert.ok(chamadasTelegram.some(c => c.metodo === 'editMessageReplyMarkup'));
  const msg = enviadas.find(m => m.text && m.text.includes('Levado do Estoque 2'));
  assert.ok(msg.text.includes('Ice Menthol: 2 — loja agora tem 2 · Estoque 2 agora tem 13'), msg.text);
});

teste('"Confirmar que levou" duas vezes: o banco recusa e o bot avisa no alerta', async (ctx) => {
  configComPedidos();
  respostas.bot_reposicao_levou = { status: 200, body: { ok: false, erro: 'Já confirmado por Lucas em 18/11 10:00.' } };
  await mandarCallback(ctx.webhook, callback(`rp:l:${ID_RODADA}`));
  const ans = chamadasTelegram.find(c => c.metodo === 'answerCallbackQuery');
  assert.ok(ans.body.text.includes('Já confirmado'), JSON.stringify(ans.body));
  assert.strictEqual(ans.body.show_alert, true);
});

teste('"Pedido feito" registra e deixa só o Copiar', async (ctx) => {
  configComPedidos();
  respostas.bot_reposicao_feito = { status: 200, body: { ok: true, unidades: 3, feito_em: '2026-11-18T15:00:00Z' } };
  const teclado = [[{ text: '📋 Copiar', copy_text: { text: 'x' } }, { text: '✅ Pedido feito', callback_data: `rp:f:${ID_RODADA}` }]];
  await mandarCallback(ctx.webhook, callback(`rp:f:${ID_RODADA}`, { teclado }));
  const edit = chamadasTelegram.find(c => c.metodo === 'editMessageReplyMarkup');
  assert.deepStrictEqual(edit.body.reply_markup.inline_keyboard, [[{ text: '📋 Copiar', copy_text: { text: 'x' } }]]);
  const msg = enviadas.find(m => m.text && m.text.includes('Pedido registrado em 18/11'));
  assert.ok(msg.text.includes('(3 un)'), msg.text);
});

teste('botão fora do grupo de pedidos não faz nada', async (ctx) => {
  configComPedidos();
  await mandarCallback(ctx.webhook, callback(`rp:f:${ID_RODADA}`, { chat: GRUPO_VENDAS }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_reposicao_feito').length, 0);
});

teste('"Copiar" de mensagem longa manda o texto puro', async (ctx) => {
  configComPedidos();
  respostas.bot_reposicao_mensagem = { status: 200, body: { ok: true, mensagem: 'Boa tarde! Pedido 015:\n2 X' } };
  await mandarCallback(ctx.webhook, callback(`rp:c:${ID_RODADA}`));
  const env = chamadasTelegram.find(c => c.metodo === 'sendMessage');
  assert.strictEqual(env.body.text, 'Boa tarde! Pedido 015:\n2 X');
  assert.strictEqual(env.body.parse_mode, undefined);
});

// --- Grupo do Estoque 2 ("estoque atualizado") -------------------------------

const GRUPO_E2 = -700;
function configComE2(id = GRUPO_E2) {
  respostas.bot_config = (body) => body.p_key === 'telegram_grupo_estoque2'
    ? { status: 200, body: { ok: true, valor: String(id) } }
    : body.p_key === 'telegram_grupo_pedidos' ? { status: 200, body: { ok: true, valor: String(GRUPO_PEDIDOS) } }
      : { status: 200, body: { ok: true, valor: '' } };
}
function updateE2(text, extra = {}) {
  const u = update(text, { chat: GRUPO_E2, nome: 'Rodrigo', ...extra });
  u.message.chat.title = 'Estoque atualizado';
  return u;
}

teste('grupo novo chamado "Estoque Atualizado" vira o Estoque 2 sozinho', async (ctx) => {
  let gravado = null;
  respostas.bot_config = () => ({ status: 200, body: { ok: true, valor: gravado || '' } });
  respostas.bot_config_set = (body) => { gravado = body.p_valor; return { status: 200, body: { ok: true } }; };
  respostas.bot_estoque2_mover = { status: 200, body: { resultados: [{ status: 'ok', direction: 'entrada', model: 'Ignite V400', flavor: 'Ice Menthol', qty: 5, saldo: 15, flavor_id: 'f1' }] } };
  const u = updateE2('+5 Ignite V400 Ice Menthol');
  u.message.chat.title = 'ESTOQUE ATUALIZADO 📦';
  const msgs = await mandarTudo(ctx.webhook, u);
  assert.strictEqual(gravado, String(GRUPO_E2));
  assert.ok(msgs.some(m => m.text.includes('Este grupo agora é o *Estoque 2*')));
  assert.ok(msgs.some(m => m.text === '✅ Estoque 2: Ignite V400 Ice Menthol agora tem 15 (+5)'), msgs.map(m => m.text).join('\n'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('grupo conhecido renomeado para "estoque atualizado" NÃO vira Estoque 2', async (ctx) => {
  respostas.bot_config = () => ({ status: 200, body: { ok: true, valor: '' } });
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [{ status: 'ok', direction: 'entrada', model: 'A', flavor: 'B', qty: 1, stock_after: 3 }] } };
  const u = update('+1 a b', { chat: GRUPO_REPOSICAO });
  u.message.chat.title = 'Estoque atualizado';
  await mandarTudo(ctx.webhook, u);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_config_set').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_estoque2_mover').length, 0);
});

teste('Estoque 2: entrada com e sem "+" mexe só no Estoque 2', async (ctx) => {
  configComE2();
  respostas.bot_estoque2_mover = (body) => ({ status: 200, body: { resultados: body.p_items.map((it, i) => ({ status: 'ok', direction: 'entrada', model: 'M', flavor: `S${i}`, qty: it.qty, saldo: it.qty, flavor_id: `f${i}` })) } });
  await mandarTudo(ctx.webhook, updateE2('+5 Ignite V400 Ice Menthol\nElfbar 40000 ice king 3'));
  const b = chamadas.find(c => c.fn === 'bot_estoque2_mover').body;
  assert.deepStrictEqual(b.p_items, [{ produto: 'Ignite V400 Ice Menthol', qty: 5 }, { produto: 'Elfbar 40000 ice king', qty: 3 }]);
  assert.strictEqual(b.p_meta.nome, 'Rodrigo');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  // entrada também marca chegada de pedido
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_reposicao_chegou').length, 1);
});

teste('Estoque 2: "-" desconta do Estoque 2 sem virar venda', async (ctx) => {
  configComE2();
  respostas.bot_estoque2_mover = { status: 200, body: { resultados: [{ status: 'ok', direction: 'saida', model: 'Ignite V400', flavor: 'Ice Menthol', qty: 1, saldo: 14 }] } };
  const [resp] = await mandar(ctx.webhook, updateE2('-1 Ignite V400 Ice Menthol'));
  assert.strictEqual(resp.text, '✅ Estoque 2: Ignite V400 Ice Menthol agora tem 14 (-1)');
  assert.deepStrictEqual(chamadas.find(c => c.fn === 'bot_estoque2_mover').body.p_items, [{ produto: 'Ignite V400 Ice Menthol', qty: -1 }]);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('Estoque 2: /levar em várias linhas (formato da contagem) e aviso no grupo de reposição', async (ctx) => {
  configComE2();
  respostas.bot_ler_estoque = { status: 200, body: [
    { modelo: 'Ignite 40000 Ice(V400Ice)', sabores: [{ sabor: 'Blueberry', qty: 0 }, { sabor: 'Grape', qty: 0 }] },
  ] };
  respostas.bot_estoque2_levar = (body) => ({ status: 200, body: { resultados: body.p_items.map(i => ({ status: 'ok', model: i.modelo, flavor: i.sabor, qty: i.qty, loja: i.qty, estoque2: 0 })) } });
  const msgs = await mandarTudo(ctx.webhook, updateE2('/levar\nIgnite 40000 Ice:\n1 Blueberry\n2 Grape'));
  assert.deepStrictEqual(chamadas.find(c => c.fn === 'bot_estoque2_levar').body.p_items, [
    { modelo: 'Ignite 40000 Ice(V400Ice)', sabor: 'Blueberry', qty: 1 }, { modelo: 'Ignite 40000 Ice(V400Ice)', sabor: 'Grape', qty: 2 }]);
  const resumo = msgs.find(m => String(m.chat_id) === String(GRUPO_E2));
  assert.ok(resumo.text.includes('Levado do Estoque 2 pra loja:* 3 un'), resumo.text);
  const aviso = msgs.find(m => String(m.chat_id) === String(process.env.REPOSICAO_CHAT_ID));
  assert.ok(aviso && aviso.text.includes('Chegou do Estoque 2* — 3 un'), JSON.stringify(msgs.map(m => [m.chat_id, m.text])));
});

teste('Estoque 2: /atualizar define o saldo', async (ctx) => {
  configComE2();
  respostas.bot_estoque2_definir = { status: 200, body: { status: 'ok', model: 'Ignite V400', flavor: 'Ice Menthol', antes: 3, saldo: 10 } };
  const [resp] = await mandar(ctx.webhook, updateE2('/atualizar Ignite V400 Ice Menthol 10'));
  const b = chamadas.find(c => c.fn === 'bot_estoque2_definir').body;
  assert.deepStrictEqual([b.p_item, b.p_qtd], [{ produto: 'Ignite V400 Ice Menthol' }, 10]);
  assert.strictEqual(resp.text, '✅ Estoque 2: Ignite V400 Ice Menthol agora tem 10 (antes 3)');
});

teste('Estoque 2: /correção lista e /correção 1 desfaz', async (ctx) => {
  configComE2();
  respostas.bot_estoque2_movimentos = { status: 200, body: [{ id: 77, quando: '2026-11-19T15:00:00Z', modelo: 'Ignite V400', sabor: 'Ice Menthol', delta: 5, saldo: 5, tipo: 'entrada', quem: 'Rodrigo', desfeito: false }] };
  respostas.bot_estoque2_desfazer = { status: 200, body: { ok: true, modelo: 'Ignite V400', sabor: 'Ice Menthol', delta: 5, saldo: 0 } };
  const [lista] = await mandar(ctx.webhook, updateE2('/correção'));
  assert.ok(lista.text.includes('1. 12:00 +5 Ignite V400 Ice Menthol'), lista.text);
  const [r] = await mandar(ctx.webhook, updateE2('/correção 1'));
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_estoque2_desfazer').body.p_mov, 77);
  assert.ok(r.text.includes('Desfeito: +5 Ignite V400 Ice Menthol. Estoque 2 agora tem 0'), r.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_correcao_listar' || c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('Estoque 2: /tirar é saída sem venda', async (ctx) => {
  configComE2();
  respostas.bot_estoque2_mover = { status: 200, body: { resultados: [{ status: 'ok', direction: 'saida', model: 'Ignite V400', flavor: 'Ice Menthol', qty: 2, saldo: 13 }] } };
  const [resp] = await mandar(ctx.webhook, updateE2('/tirar 2 Ignite V400 Ice Menthol'));
  assert.deepStrictEqual(chamadas.find(c => c.fn === 'bot_estoque2_mover').body.p_items, [{ produto: 'Ignite V400 Ice Menthol', qty: -2 }]);
  assert.strictEqual(resp.text, '✅ Estoque 2: Ignite V400 Ice Menthol agora tem 13 (-2)');
});

teste('Estoque 2: saída maior que o saldo avisa', async (ctx) => {
  configComE2();
  respostas.bot_estoque2_mover = { status: 200, body: { resultados: [{ status: 'estoque_insuficiente', model: 'Ignite V400', flavor: 'Ice Menthol', qty: 9, saldo: 3, input: 'x' }] } };
  const [resp] = await mandar(ctx.webhook, updateE2('/tirar 9 Ignite V400 Ice Menthol'));
  assert.ok(resp.text.includes('o Estoque 2 só tem 3'), resp.text);
});

teste('/levar no Estoque 2 e no grupo de reposição: quantidade no fim', async (ctx) => {
  configComE2();
  respostas.bot_estoque2_levar = { status: 200, body: { resultados: [{ status: 'ok', model: 'Ignite V400', flavor: 'Ice Menthol', qty: 3, loja: 4, estoque2: 12 }] } };
  const [r1] = await mandar(ctx.webhook, updateE2('/levar Ignite V400 Ice Menthol 3'));
  assert.ok(r1.text.includes('3 do Estoque 2 pra loja. Loja agora tem 4 · Estoque 2 agora tem 12'), r1.text);
  assert.deepStrictEqual(chamadas.find(c => c.fn === 'bot_estoque2_levar').body.p_items, [{ produto: 'Ignite V400 Ice Menthol', qty: 3 }]);
  const [r2] = await mandar(ctx.webhook, update('/levar Ignite V400 Ice Menthol 3', { chat: GRUPO_REPOSICAO }));
  assert.ok(r2.text.includes('Loja agora tem 4'), r2.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_estoque2_levar').length, 2);
});

teste('/levar no grupo de vendas é recusado', async (ctx) => {
  configComE2();
  const [resp] = await mandar(ctx.webhook, update('/levar Ignite V400 Ice Menthol 3', { chat: GRUPO_VENDAS }));
  assert.ok(resp.text.includes('grupo de reposição'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_estoque2_levar').length, 0);
});

teste('nomes do grupo do Estoque 2: maiúscula, acento e emoji não atrapalham', async (ctx) => {
  assert.ok(ctx.mod.tituloEhEstoque2('Estoque secundario'));
  assert.ok(ctx.mod.tituloEhEstoque2('📦 ESTOQUE SECUNDÁRIO'));
  assert.ok(ctx.mod.tituloEhEstoque2('Estoque Atualizado!'));
  assert.ok(!ctx.mod.tituloEhEstoque2('REPOSIÇÃO RODRIGO'));
});



teste('/comandos no grupo de vendas: só o que vale ali, com status (⛔ cobrança, ⚠️ com erro)', async (ctx) => {
  respostas.bot_comandos_status = { status: 200, body: { socio: false, desligados: ['cobranca'], erros: [{ chave: '/troca', n: 2 }] } };
  const msgs = await mandarTudo(ctx.webhook, update('/comandos', { from: FUNCIONARIO }));
  const t = msgs.map(m => m.text).join('\n');
  assert.ok(t.includes('Grupo de VENDAS'), t);
  assert.ok(t.includes('⛔ *Cobrança*'), t);
  assert.ok(t.includes('⚠️ */troca*'), t);
  assert.ok(t.includes('✅ *Baixa*'), t);
  assert.ok(!t.includes('Estoque 2'), t);
});

teste('/ajuda mostra o mesmo que /comandos; no Estoque 2, a lista do Estoque 2', async (ctx) => {
  configComE2();
  respostas.bot_comandos_status = { status: 200, body: { socio: false, desligados: [], erros: [{ chave: 'e2:/levar', n: 1 }] } };
  const msgs = await mandarTudo(ctx.webhook, updateE2('/ajuda'));
  const t = msgs.map(m => m.text).join('\n');
  assert.ok(t.includes('ESTOQUE SECUNDÁRIO'), t);
  assert.ok(t.includes('⚠️ */levar*'), t);
  assert.ok(t.includes('✅ */contagem*'), t);
  assert.ok(!t.includes('Grupo de VENDAS'), t);
});

teste('/comandos tudo: sócio vê todos os grupos e os erros da semana; funcionário não', async (ctx) => {
  respostas.bot_comandos_status = { status: 200, body: { socio: true, desligados: ['cobranca', 'sem_pagamento'], erros: [{ chave: '/caixa', n: 3 }, { chave: 'baixa', n: 1 }] } };
  const msgs = await mandarTudo(ctx.webhook, update('/comandos tudo'));
  const t = msgs.map(m => m.text).join('\n');
  for (const g of ['VENDAS', 'ENTRADAS', 'ESTOQUE SECUNDÁRIO', 'PEDIDOS', 'FATURAMENTO']) assert.ok(t.includes(g), g);
  assert.ok(t.includes('⚠️ /caixa — 3x'), t);
  assert.ok(t.includes('⛔ *Sem pagamento (3h)*'), t);
  assert.ok(t.includes('⚠️ Baixa (-) — 1x'), t);
  respostas.bot_comandos_status = { status: 200, body: { socio: false, desligados: [], erros: [] } };
  const m2 = await mandarTudo(ctx.webhook, update('/comandos tudo', { from: FUNCIONARIO }));
  const t2 = m2.map(m => m.text).join('\n');
  assert.ok(t2.includes('só para os sócios'), t2);
  assert.ok(!t2.includes('Grupo de PEDIDOS'), t2);
});

teste('erro dentro de um comando é gravado em bot_erros com a chave do comando', async (ctx) => {
  respostas.bot_ler_estoque = { status: 500, body: { message: 'caiu' } };
  await mandarTudo(ctx.webhook, update('/zerados'));
  await new Promise(r => setTimeout(r, 50));
  const reg = chamadas.filter(c => c.fn === 'bot_erro_registrar');
  assert.ok(reg.length >= 1, JSON.stringify(chamadas.map(c => c.fn)));
  assert.strictEqual(reg[0].body.p_chave, '/zerados');
});

teste('parseContagem: títulos, dual flavor com +, ESGOTADO e ESTOQUE TOTAL ignorado', async (ctx) => {
  const r = ctx.mod.parseContagem('/contagem\nIgnite 40K:\n1 Blueberry\n2 Cherry Watermelon\n\nBlack Sheep 40K:\n1 Grape + Menthol\n\nElfbar BC Create 40K:\nESGOTADO\n\nESTOQUE TOTAL: 4 unidades\n9 Lixo');
  assert.deepStrictEqual(r.itens.map(i => [i.modelo, i.sabor, i.qtd]), [
    ['Ignite 40K', 'Blueberry', 1], ['Ignite 40K', 'Cherry Watermelon', 2], ['Black Sheep 40K', 'Grape / Menthol', 1]]);
  assert.deepStrictEqual(r.esgotados, ['Elfbar BC Create 40K']);
  assert.strictEqual(r.totalLista, 4);
});

teste('/contagem no Estoque 2 grava o que reconheceu e lista o resto', async (ctx) => {
  configComE2();
  respostas.bot_ler_estoque = { status: 200, body: [
    { modelo: 'Ignite 40000 Ice(V400Ice)', sabores: [{ sabor: 'Blueberry', qty: 0 }, { sabor: 'Grape', qty: 0 }] },
    { modelo: 'Ignite 40000 Mix (V400Mix)', sabores: [{ sabor: 'Banana Cherry/Grape Ice', qty: 0 }] },
  ] };
  respostas.bot_estoque2_contagem = (body) => ({ status: 200, body: { ok: true, total: body.p_items ? 0 : body.p_itens.reduce((a, i) => a + i.qtd, 0), modelos: 1, sabores: body.p_itens.length, nao_encontrados: [] } });
  const msgs = await mandarTudo(ctx.webhook, updateE2('/contagem\nIgnite 40000 Ice:\n2 Blueberry\n1 Sabor Que Nao Existe\n\nESTOQUE TOTAL 3'));
  const b = chamadas.find(c => c.fn === 'bot_estoque2_contagem').body;
  assert.deepStrictEqual(b.p_itens, [{ modelo: 'Ignite 40000 Ice(V400Ice)', sabor: 'Blueberry', qtd: 2 }]);
  const texto = msgs.map(m => m.text).join('\n');
  assert.ok(texto.includes('Contagem do Estoque 2 gravada:* 2 unidades'), texto);
  assert.ok(texto.includes('Não reconheci (1)'), texto);
  assert.ok(texto.includes('Sabor Que Nao Existe'), texto);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('parseLevar aceita quantidade no fim, no começo e sem número', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.parseLevar('/levar Ignite V400 Ice Menthol 3'), [{ produto: 'Ignite V400 Ice Menthol', qty: 3 }]);
  assert.deepStrictEqual(ctx.mod.parseLevar('/levar 2 Elfbar 30000 Cherry'), [{ produto: 'Elfbar 30000 Cherry', qty: 2 }]);
  assert.deepStrictEqual(ctx.mod.parseLevar('/levar Elfbar 30000 Cherry'), [{ produto: 'Elfbar 30000 Cherry', qty: 1 }]);
  assert.deepStrictEqual(ctx.mod.parseLevar('/levar\nA b 2\nC d 1'), [{ produto: 'A b', qty: 2 }, { produto: 'C d', qty: 1 }]);
});

teste('entrada no grupo de reposição mostra o que chegou e o que faltou do pedido', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [{ status: 'ok', direction: 'entrada', model: 'Ignite 5500 (V55)', flavor: 'Strawberry Ice', qty: 2, stock_after: 2, flavor_id: 'f2' }] } };
  respostas.bot_reposicao_chegou = { status: 200, body: { ok: true, pedidos: [{ id: 'p', feito_em: '2026-11-18T15:00:00Z', completo: false, pedido: 3, chegou: 2, faltam: [{ modelo: 'Ignite 5500 (V55)', sabor: 'Grape Ice', qtd: 1 }] }] } };
  const msgs = await mandarTudo(ctx.webhook, update('+2 ignite 5500 strawberry ice', { chat: GRUPO_REPOSICAO }));
  assert.deepStrictEqual(chamadas.find(c => c.fn === 'bot_reposicao_chegou').body.p_itens, [{ flavor_id: 'f2', qty: 2 }]);
  const aviso = msgs.find(m => m.text.includes('Pedido de 18/11'));
  assert.ok(aviso.text.includes('chegou 2 de 3 un'), aviso.text);
  assert.ok(aviso.text.includes('• 1 Ignite 5500 (V55) Grape Ice'), aviso.text);
});

// --- /estoque: pods separados dos acompanhamentos --------------------------

// Estoque falso no formato da bot_ler_estoque (agrupado por modelo).
const ESTOQUE_MISTO = {
  status: 200,
  body: [
    {
      modelo: 'Ignite 50000 (V500)',
      sabores: [
        { sabor: 'Strawberry Kiwi', qty: 4 },
        { sabor: 'Grape Ice', qty: 0 },
        { sabor: 'Watermelon Ice', qty: 1 },
        { sabor: 'Cool Menthol', qty: 0 },
        { sabor: 'Blueberry', qty: 14 },
      ],
    },
    { modelo: 'Elfbar 30000', sabores: [{ sabor: 'Cherry', qty: 8 }] },
    { modelo: 'Fini Beijos', sabores: [{ sabor: 'Morango', qty: 20 }] },
    { modelo: 'Kitkat', sabores: [{ sabor: 'Ao leite', qty: 47 }] },
    { modelo: 'Stikadinho', sabores: [{ sabor: 'Original', qty: 63 }] },
  ],
};

function configNaoPods() {
  respostas.bot_config = (body) => body.p_key === 'bot_nao_pods'
    ? { status: 200, body: { ok: true, valor: 'fini,kitkat,trident,stikadinho,essencia,blvk,chocolate,bala,doce,pilha,carregador' } }
    : { status: 200, body: { ok: true, valor: '' } };
}

teste('/estoque conta só pods e joga os acompanhamentos pro fim', async (ctx) => {
  configNaoPods();
  respostas.bot_ler_estoque = ESTOQUE_MISTO;
  const [resp] = await mandar(ctx.webhook, update('/estoque'));

  // 19 do Ignite + 8 do Elfbar = 27 pods. Os 130 de doce ficam de fora.
  assert.ok(resp.text.includes('🧮 Total de pods: *27*'), resp.text);
  assert.ok(resp.text.includes('Ignite 50000 (V500)*: 19'), resp.text);
  assert.ok(resp.text.includes('Elfbar 30000*: 8'), resp.text);

  assert.ok(resp.text.includes('🍬 Acompanhamentos:'), resp.text);
  assert.ok(resp.text.includes('Stikadinho 63'), resp.text);
  assert.ok(resp.text.includes('Kitkat 47'), resp.text);
  assert.ok(resp.text.includes('Fini Beijos 20'), resp.text);
  assert.ok(resp.text.includes('(total 130)'), resp.text);

  // Acompanhamento não pode aparecer na lista de pods.
  const listaPods = resp.text.split('🍬')[0];
  assert.ok(!listaPods.includes('Kitkat'), listaPods);
  assert.ok(!listaPods.includes('Total geral'), 'o total que misturava tudo saiu');
});

teste('/estoque detalhado lista os sabores, zerados primeiro', async (ctx) => {
  configNaoPods();
  respostas.bot_ler_estoque = ESTOQUE_MISTO;
  const respostasBot = await mandar(ctx.webhook, update('/estoque detalhado'));
  await new Promise(r => setTimeout(r, 150));
  const t = respostasBot.map(r => r.text).join('\n');

  assert.ok(t.includes('📦 *Ignite 50000 (V500)* · 19 un'), t);
  assert.ok(t.includes('❌ Grape Ice · 0'), t);
  assert.ok(t.includes('❌ Cool Menthol · 0'), t);
  assert.ok(t.includes('⚠️ Watermelon Ice · 1'), t);
  assert.ok(t.includes('Strawberry Kiwi · 4'), t);

  // A ordem é o ponto: zerado, depois o que está acabando, depois o resto.
  const bloco = t.slice(t.indexOf('Ignite 50000'));
  const pos = n => bloco.indexOf(n);
  assert.ok(pos('Cool Menthol') < pos('Watermelon Ice'), bloco);
  assert.ok(pos('Watermelon Ice') < pos('Strawberry Kiwi'), bloco);
  assert.ok(pos('Strawberry Kiwi') < pos('Blueberry'), bloco);
});

teste('/estoque detalhado põe os acompanhamentos no fim, separados', async (ctx) => {
  configNaoPods();
  respostas.bot_ler_estoque = ESTOQUE_MISTO;
  const respostasBot = await mandar(ctx.webhook, update('/estoque detalhado'));
  await new Promise(r => setTimeout(r, 150));
  const t = respostasBot.map(r => r.text).join('\n');

  assert.ok(t.includes('🍬 *Acompanhamentos* · 130 un'), t);
  assert.ok(t.indexOf('Elfbar 30000') < t.indexOf('Acompanhamentos'), 'pod tem que vir antes');
  assert.ok(t.indexOf('Acompanhamentos') < t.indexOf('Ao leite'), 'Kitkat tem que vir depois do cabeçalho');
});

teste('/estoque detalhado longo quebra sem cortar modelo no meio', async (ctx) => {
  configNaoPods();
  const body = [];
  for (let m = 0; m < 30; m++) {
    const sabores = [];
    for (let f = 0; f < 10; f++) sabores.push({ sabor: `Sabor bem comprido numero ${f}`, qty: f });
    body.push({ modelo: `MODELO COMPRIDO NUMERO ${m}`, sabores });
  }
  respostas.bot_ler_estoque = { status: 200, body };

  const antes = enviadas.length;
  await mandar(ctx.webhook, update('/estoque detalhado'));
  await new Promise(r => setTimeout(r, 400));
  const partes = enviadas.slice(antes);

  assert.ok(partes.length > 1, `devia ter quebrado: ${partes.length}`);
  for (const p of partes) assert.ok(p.text.length <= 4096, `passou de 4096: ${p.text.length}`);
  // Nenhuma parte pode começar com linha de sabor solta.
  for (const p of partes.slice(1)) {
    assert.ok(/^(📦|🍬)/.test(p.text.trim()), `parte começa no meio de um modelo:\n${p.text.slice(0, 80)}`);
  }
});

teste('config de acompanhamentos fora do ar cai na lista padrão', async (ctx) => {
  respostas.bot_config = { status: 500, body: { message: 'boom' } };
  respostas.bot_ler_estoque = ESTOQUE_MISTO;
  const [resp] = await mandar(ctx.webhook, update('/estoque'));
  assert.ok(resp.text.includes('Total de pods: *27*'), `o padrão tem que segurar: ${resp.text}`);
  assert.ok(resp.text.includes('Acompanhamentos'), resp.text);
});

teste('palavra nova em bot_nao_pods reclassifica sem deploy', async (ctx) => {
  respostas.bot_config = (body) => body.p_key === 'bot_nao_pods'
    ? { status: 200, body: { ok: true, valor: 'fini,kitkat,stikadinho,elfbar' } }
    : { status: 200, body: { ok: true, valor: '' } };
  respostas.bot_ler_estoque = ESTOQUE_MISTO;
  const [resp] = await mandar(ctx.webhook, update('/estoque'));
  // Elfbar virou acompanhamento: sobram 19 pods.
  assert.ok(resp.text.includes('Total de pods: *19*'), resp.text);
  assert.ok(resp.text.includes('Elfbar 30000 8'), resp.text);
});

teste('ehAcompanhamento ignora maiúscula e acento', async (ctx) => {
  const palavras = ['essencia', 'fini'];
  assert.strictEqual(ctx.mod.ehAcompanhamento('Essência de Baunilha', palavras), true);
  assert.strictEqual(ctx.mod.ehAcompanhamento('FINI BEIJOS', palavras), true);
  assert.strictEqual(ctx.mod.ehAcompanhamento('Ignite 50000', palavras), false);
});

// Estoque com marca: seda, isqueiro e chiclete não têm palavra da lista no
// nome — quem os separa é a marca. Kitkat vem sem marca: cai na lista.
const ESTOQUE_COM_MARCA = {
  status: 200,
  body: [
    { modelo: 'Ignite 50000 (V500)', marca: 'Ignite', sabores: [{ sabor: 'Grape Ice', qty: 10 }] },
    { modelo: 'Elfbar 30000', marca: '', sabores: [{ sabor: 'Cherry', qty: 8 }] },
    { modelo: 'Seda Smoking', marca: 'Tabacaria', sabores: [{ sabor: 'King Size', qty: 30 }] },
    { modelo: 'Isqueiro BIC', marca: 'TABACARIA', sabores: [{ sabor: 'Grande', qty: 12 }] },
    { modelo: 'Chiclete Trento', marca: 'Complementos', sabores: [{ sabor: 'Menta', qty: 5 }] },
    { modelo: 'Kitkat', sabores: [{ sabor: 'Ao leite', qty: 4 }] },
  ],
};

teste('/estoque tira Tabacaria e Complementos dos pods pela marca', async (ctx) => {
  configNaoPods();
  respostas.bot_ler_estoque = ESTOQUE_COM_MARCA;
  const [resp] = await mandar(ctx.webhook, update('/estoque'));
  // 10 do Ignite + 8 do Elfbar (marca vazia, fora da lista = pod).
  assert.ok(resp.text.includes('🧮 Total de pods: *18*'), resp.text);
  const listaPods = resp.text.split('🍬')[0];
  for (const n of ['Seda', 'Isqueiro', 'Chiclete', 'Kitkat']) assert.ok(!listaPods.includes(n), `${n} na lista de pods`);
  assert.ok(resp.text.includes('Seda Smoking 30'), resp.text);
  assert.ok(resp.text.includes('Isqueiro BIC 12'), resp.text);
  assert.ok(resp.text.includes('Chiclete Trento 5'), resp.text);
  assert.ok(resp.text.includes('Kitkat 4'), resp.text);
  assert.ok(resp.text.includes('(total 51)'), resp.text);
});

teste('/estoque detalhado também separa pela marca', async (ctx) => {
  configNaoPods();
  respostas.bot_ler_estoque = ESTOQUE_COM_MARCA;
  const respostasBot = await mandar(ctx.webhook, update('/estoque detalhado'));
  await new Promise(r => setTimeout(r, 150));
  const t = respostasBot.map(r => r.text).join('\n');
  assert.ok(t.startsWith('📦 *Estoque detalhado* · 18 pods'), t);
  assert.ok(t.includes('🍬 *Acompanhamentos* · 51 un'), t);
  assert.ok(t.indexOf('Acompanhamentos') < t.indexOf('Seda Smoking'), t);
  assert.ok(t.indexOf('Acompanhamentos') < t.indexOf('Chiclete Trento'), t);
});

teste('ehAcompanhamento: marca decide; marca vazia cai na lista', async (ctx) => {
  const palavras = ['fini'];
  assert.strictEqual(ctx.mod.ehAcompanhamento('Seda', palavras, 'Tabacaria'), true);
  assert.strictEqual(ctx.mod.ehAcompanhamento('Chiclete', palavras, ' complementos '), true);
  assert.strictEqual(ctx.mod.ehAcompanhamento('Ignite 50000', palavras, 'Ignite'), false);
  assert.strictEqual(ctx.mod.ehAcompanhamento('Fini Beijos', palavras, 'Ignite'), true, 'lista continua valendo');
  assert.strictEqual(ctx.mod.ehAcompanhamento('Seda', palavras, ''), false);
  assert.strictEqual(ctx.mod.ehAcompanhamento('Seda', palavras, null), false);
});

// --- Grupos de PEDIDOS e FATURAMENTO não mexem em estoque nem em caixa -----

teste('baixa no grupo de PEDIDOS é recusada, sem tocar no estoque', async (ctx) => {
  configComPedidos();
  const [resp] = await mandar(ctx.webhook, update('-2 elfbar 30000 cherry', { chat: GRUPO_PEDIDOS }));
  assert.ok(resp.text.includes('só para montar pedido ao fornecedor'), resp.text);
  assert.ok(resp.text.includes('grupo de VENDAS'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('entrada e despesa no grupo de PEDIDOS também são recusadas', async (ctx) => {
  configComPedidos();
  const [entrada] = await mandar(ctx.webhook, update('+2 elfbar 30000 cherry', { chat: GRUPO_PEDIDOS }));
  assert.ok(entrada.text.includes('só para montar pedido'), entrada.text);

  const [despesa] = await mandar(ctx.webhook, update('+25 ENTREGA', { chat: GRUPO_PEDIDOS }));
  assert.ok(despesa.text.includes('só para montar pedido'), despesa.text);

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_despesa_rod_registrar').length, 0);
});

teste('comprovante no grupo de PEDIDOS é recusado, sem ler a imagem', async (ctx) => {
  configComPedidos();
  const [resp] = await mandar(ctx.webhook, updateArquivo({ chat: GRUPO_PEDIDOS }));
  assert.ok(resp.text.includes('só para montar pedido'), resp.text);
  assert.strictEqual(chamadasGemini.length, 0, 'nem podia chamar o Gemini');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
});

teste('comprovante no grupo de FATURAMENTO é recusado', async (ctx) => {
  configComFaturamento();
  const [resp] = await mandar(ctx.webhook, updateArquivo({ chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('só para os números do faturamento'), resp.text);
  assert.ok(resp.text.includes('grupo de VENDAS'), resp.text);
  assert.strictEqual(chamadasGemini.length, 0);
});

teste('baixa no grupo de FATURAMENTO é recusada', async (ctx) => {
  configComFaturamento();
  const [resp] = await mandar(ctx.webhook, update('-2 elfbar 30000 cherry', { chat: GRUPO_FATURAMENTO }));
  assert.ok(resp.text.includes('só para os números do faturamento'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('"/atacado + baixas" no grupo de PEDIDOS também é recusado', async (ctx) => {
  configComPedidos();
  const [resp] = await mandar(ctx.webhook, update('/atacado\n-2 elfbar 30000 cherry', { chat: GRUPO_PEDIDOS }));
  assert.ok(resp.text.includes('só para montar pedido'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_marcar_atacado').length, 0);
});

// O que esses grupos ACEITAM continua funcionando.
teste('o grupo de PEDIDOS continua aceitando /pedido', async (ctx) => {
  configComPedidos();
  respostas.bot_reposicao_criar = { status: 200, body: { ok: true, id: 'x', lista: null, buscar: [], pedir: [], ninguem: [] } };
  const [resp] = await mandar(ctx.webhook, update('/pedido', { chat: GRUPO_PEDIDOS }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_reposicao_criar').length, 1);
  assert.ok(resp.text.includes('REPOSIÇÃO'), resp.text);
});

teste('a baixa no grupo de VENDAS segue intocada', async (ctx) => {
  configComPedidos();
  respostas.bot_movimentar_estoque = {
    status: 200,
    body: {
      resultados: [{
        status: 'ok', direction: 'baixa', model: 'Elfbar 30000',
        flavor: 'Cherry', qty: 2, stock_after: 8, sale_id: '77',
      }],
    },
  };
  const [resp] = await mandar(ctx.webhook, update('-2 elfbar 30000 cherry'));
  assert.ok(resp.text.includes('Baixa registrada'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1);
});

// --- Lembrete mensal dos chips ---------------------------------------------

// Config com os dois grupos configuráveis e a trava do lembrete vazia.
function configLembrete({ pedidos = -400, faturamento = -300, ultimo = '' } = {}) {
  respostas.bot_config = (body) => {
    if (body.p_key === 'telegram_grupo_pedidos') return { status: 200, body: { ok: true, valor: String(pedidos || '') } };
    if (body.p_key === 'telegram_grupo_faturamento') return { status: 200, body: { ok: true, valor: String(faturamento || '') } };
    if (body.p_key === 'bot_lembrete_chips') return { status: 200, body: { ok: true, valor: ultimo } };
    return { status: 200, body: { ok: true, valor: '' } };
  };
}

teste('o lembrete vai pros cinco destinos conhecidos', async (ctx) => {
  configLembrete();
  respostas.bot_config_set = { status: 200, body: { ok: true } };

  const enviou = await ctx.mod.enviarLembreteChips();
  assert.strictEqual(enviou, true);

  const destinos = enviadas.map(e => String(e.chat_id)).sort();
  assert.deepStrictEqual(destinos, ['-100', '-200', '-300', '-400', '111'].sort(),
    `destinos errados: ${JSON.stringify(destinos)}`);
  for (const e of enviadas) {
    assert.strictEqual(e.text, '📱 *Recarregar os CHIPS de telefone!!!*', e.text);
  }
});

teste('grupo não configurado é pulado, sem quebrar o resto', async (ctx) => {
  configLembrete({ pedidos: '', faturamento: '' });
  respostas.bot_config_set = { status: 200, body: { ok: true } };

  await ctx.mod.enviarLembreteChips();
  const destinos = enviadas.map(e => String(e.chat_id)).sort();
  assert.deepStrictEqual(destinos, ['-100', '-200', '111'].sort(), JSON.stringify(destinos));
});

teste('destino repetido não recebe duas vezes', async (ctx) => {
  // Alguém aponta o grupo de faturamento pro de vendas por engano.
  configLembrete({ faturamento: -100 });
  respostas.bot_config_set = { status: 200, body: { ok: true } };

  await ctx.mod.enviarLembreteChips();
  const vendas = enviadas.filter(e => String(e.chat_id) === '-100');
  assert.strictEqual(vendas.length, 1, 'mandou repetido pro mesmo chat');
});

// O ponto da trava: o cron roda de hora em hora no dia 20.
teste('roda de novo no mesmo dia e NÃO manda de novo', async (ctx) => {
  configLembrete();
  respostas.bot_config_set = { status: 200, body: { ok: true } };

  await ctx.mod.enviarLembreteChips();
  const quantas = enviadas.length;
  assert.strictEqual(await ctx.mod.enviarLembreteChips(), false);
  assert.strictEqual(enviadas.length, quantas, 'não podia mandar de novo');
});

teste('grava a data do envio na config', async (ctx) => {
  configLembrete();
  respostas.bot_config_set = { status: 200, body: { ok: true } };
  await ctx.mod.enviarLembreteChips();

  const rpc = chamadas.filter(c => c.fn === 'bot_config_set' && c.body.p_key === 'bot_lembrete_chips');
  assert.strictEqual(rpc.length, 1);
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(rpc[0].body.p_valor), rpc[0].body.p_valor);
});

// Reinício do Render no dia 20 não pode repetir a mensagem: a memória zera,
// mas a config lembra.
teste('data já gravada segura o envio mesmo com a memória zerada', async (ctx) => {
  const hoje = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  configLembrete({ ultimo: hoje });

  assert.strictEqual(await ctx.mod.enviarLembreteChips(), false);
  assert.strictEqual(enviadas.length, 0, `não podia mandar nada: ${JSON.stringify(enviadas)}`);
});

// Sem a chave na lista branca, a gravação falha. O lembrete ainda sai UMA vez
// (e não uma por hora), porque a memória segura dentro do mesmo processo.
teste('config que não grava não faz o lembrete repetir de hora em hora', async (ctx) => {
  configLembrete();
  respostas.bot_config_set = { status: 200, body: { ok: false, erro: 'chave não permitida para escrita' } };

  assert.strictEqual(await ctx.mod.enviarLembreteChips(), true);
  const quantas = enviadas.length;
  assert.ok(quantas > 0, 'o lembrete tem que sair mesmo sem conseguir gravar');
  assert.strictEqual(await ctx.mod.enviarLembreteChips(), false);
  assert.strictEqual(enviadas.length, quantas);
});

teste('o lembrete é agendado de hora em hora no dia 20', async (ctx) => {
  // 10h às 23h do dia 20: se o serviço estiver dormindo às 10:00, o node-cron
  // não dispara atrasado e o lembrete se perderia por um mês.
  assert.strictEqual(ctx.mod.CRON_LEMBRETE_CHIPS, '0 10-23 20 * *');
});

// --- /lembrete-teste -------------------------------------------------------

teste('/lembrete-teste dispara na hora pra todos e confirma pro dono', async (ctx) => {
  configLembrete();
  const [primeira] = await mandar(ctx.webhook, update('/lembrete-teste'));
  await new Promise(r => setTimeout(r, 200));

  const lembretes = enviadas.filter(e => e.text === '📱 *Recarregar os CHIPS de telefone!!!*');
  assert.strictEqual(lembretes.length, 5, `devia ir pros 5 destinos: ${lembretes.length}`);

  const confirmacao = enviadas.find(e => e.text.includes('Lembrete de teste'));
  assert.ok(confirmacao, 'faltou confirmar pro dono');
  assert.ok(confirmacao.text.includes('5* de 5'), confirmacao.text);
  assert.ok(primeira, 'alguma resposta tinha que sair');
});

// Testar no dia 20 não pode cancelar o lembrete de verdade.
teste('/lembrete-teste não mexe na trava do dia 20', async (ctx) => {
  configLembrete();
  respostas.bot_config_set = { status: 200, body: { ok: true } };

  await mandar(ctx.webhook, update('/lembrete-teste'));
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_config_set').length, 0,
    'o teste não pode gravar a data do envio');

  // E o lembrete de verdade ainda sai depois.
  assert.strictEqual(await ctx.mod.enviarLembreteChips(), true);
});

teste('/lembreteteste (sem hífen) também funciona', async (ctx) => {
  configLembrete();
  await mandar(ctx.webhook, update('/lembreteteste'));
  await new Promise(r => setTimeout(r, 200));
  assert.ok(enviadas.some(e => e.text.includes('CHIPS')), JSON.stringify(enviadas));
});

teste('/lembrete-teste do funcionário é ignorado', async (ctx) => {
  configLembrete();
  await mandar(ctx.webhook, update('/lembrete-teste', { from: FUNCIONARIO }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0, `não devia mandar nada: ${JSON.stringify(enviadas)}`);
});

// --- /traduzir -------------------------------------------------------------

const GRUPO_TRADUCAO = -500;

function configTraducao({ traducao = GRUPO_TRADUCAO, pedidos = GRUPO_PEDIDOS } = {}) {
  respostas.bot_config = (body) => {
    if (body.p_key === 'telegram_grupo_traducao') return { status: 200, body: { ok: true, valor: String(traducao || '') } };
    if (body.p_key === 'telegram_grupo_pedidos') return { status: 200, body: { ok: true, valor: String(pedidos || '') } };
    return { status: 200, body: { ok: true, valor: '' } };
  };
}

// Lista real: modelo abreviado, com e sem asterisco, sabor escrito errado.
const LISTA_FORNECEDOR = [
  '*V500:*',
  '2 green apple',
  '2 kiwi acai',
  '1 pineapple mango',
  '',
  'Dinner landy 20k:',
  '2 apppe peach ice',
  '1 grape ice',
].join('\n');

const TRADUCAO_OK = {
  status: 200,
  body: {
    ok: true, casaram: 5, nao_casaram: 0, unidades: 8,
    itens: [
      { qtd: 2, modelo: 'Ignite 50000 (V500)', sabor: 'Green Apple', linha: '+2 Ignite 50000 (V500) Green Apple', mudou: true },
      { qtd: 2, modelo: 'Ignite 50000 (V500)', sabor: 'Kiwi Acai', linha: '+2 Ignite 50000 (V500) Kiwi Acai', mudou: true },
      { qtd: 1, modelo: 'Ignite 50000 (V500)', sabor: 'Pineapple Mango', linha: '+1 Ignite 50000 (V500) Pineapple Mango', mudou: true },
      { qtd: 2, modelo: 'Dinner Lady Luma 20000', sabor: 'Apple Peach Ice', linha: '+2 Dinner Lady Luma 20000 Apple Peach Ice', mudou: true },
      { qtd: 1, modelo: 'Dinner Lady Luma 20000', sabor: 'Grape Ice', linha: '+1 Dinner Lady Luma 20000 Grape Ice', mudou: true },
    ],
    faltantes: [],
  },
};

teste('parser lê modelo abreviado e sabores com quantidade', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.parseListaTraducao(LISTA_FORNECEDOR), [
    { modelo: 'V500', sabor: 'green apple', qtd: 2 },
    { modelo: 'V500', sabor: 'kiwi acai', qtd: 2 },
    { modelo: 'V500', sabor: 'pineapple mango', qtd: 1 },
    { modelo: 'Dinner landy 20k', sabor: 'apppe peach ice', qtd: 2 },
    { modelo: 'Dinner landy 20k', sabor: 'grape ice', qtd: 1 },
  ]);
});

// O ponto do parser: não depender de asterisco, dois-pontos nem emoji.
teste('parser funciona sem asterisco, sem dois-pontos e com marcador', async (ctx) => {
  const itens = ctx.mod.parseListaTraducao(
    'ICE KING 40k\n• 2 grape ice\n- 3 mint\n1 blueberry',
  );
  assert.deepStrictEqual(itens, [
    { modelo: 'ICE KING 40k', sabor: 'grape ice', qtd: 2 },
    { modelo: 'ICE KING 40k', sabor: 'mint', qtd: 3 },
    { modelo: 'ICE KING 40k', sabor: 'blueberry', qtd: 1 },
  ]);
});

teste('parser descarta ruído, separador e sabor órfão', async (ctx) => {
  const itens = ctx.mod.parseListaTraducao(
    '━━━━━━━━\n📣 RECADOS AOS CLIENTES\n2 orfao sem modelo antes\nV500\n2 grape ice\n🔥 PROMOÇÃO: leve 10',
  );
  assert.deepStrictEqual(itens, [{ modelo: 'V500', sabor: 'grape ice', qtd: 2 }]);
});

teste('sabor em bullet sem quantidade vale 1', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.parseListaTraducao('V500\n• grape ice'), [
    { modelo: 'V500', sabor: 'grape ice', qtd: 1 },
  ]);
});

teste('/traduzir devolve a lista pronta, em bloco de código separado', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = TRADUCAO_OK;

  await mandar(ctx.webhook, update(`/traduzir\n${LISTA_FORNECEDOR}`, { chat: GRUPO_TRADUCAO }));
  await new Promise(r => setTimeout(r, 250));

  // Os itens vão pra RPC com o texto do fornecedor, sem tradução local.
  const rpc = chamadas.filter(c => c.fn === 'bot_traduzir_lista');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_itens.length, 5);
  assert.deepStrictEqual(rpc[0].body.p_itens[0], { modelo: 'V500', sabor: 'green apple', qtd: 2 });

  const cabecalho = enviadas.find(e => e.text.includes('Lista pronta'));
  assert.ok(cabecalho, JSON.stringify(enviadas));
  assert.ok(cabecalho.text.includes('_5 itens · 8 unidades_'), cabecalho.text);

  // O bloco de código tem que estar SOZINHO na mensagem: no celular um toque
  // copia a mensagem inteira.
  const bloco = enviadas.find(e => e.text.startsWith('```'));
  assert.ok(bloco, JSON.stringify(enviadas.map(e => e.text)));
  assert.ok(bloco.text.includes('+2 Ignite 50000 (V500) Green Apple'), bloco.text);
  assert.ok(bloco.text.includes('+1 Dinner Lady Luma 20000 Grape Ice'), bloco.text);
  assert.ok(!bloco.text.includes('Lista pronta'), 'o cabeçalho não pode entrar no bloco');
  assert.ok(!bloco.text.includes('Copie o bloco'), 'o rodapé não pode entrar no bloco');

  const rodape = enviadas.find(e => e.text.includes('Copie o bloco acima'));
  assert.ok(rodape, 'faltou o rodapé');
});

// SÓ TRADUZ: não pode encostar em estoque.
teste('/traduzir não dá entrada nem mexe no estoque', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = TRADUCAO_OK;
  await mandar(ctx.webhook, update(`/traduzir\n${LISTA_FORNECEDOR}`, { chat: GRUPO_TRADUCAO }));
  await new Promise(r => setTimeout(r, 250));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('itens não reconhecidos saem listados no fim', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = {
    status: 200,
    body: {
      ok: true, casaram: 1, nao_casaram: 2, unidades: 2,
      itens: [{ qtd: 2, linha: '+2 Ignite 50000 (V500) Green Apple' }],
      faltantes: [
        { qtd: 2, modelo: 'S200 SLIM', sabor: 'grape ice', achou_modelo: false },
        { qtd: 1, modelo: 'BC PRO 40k', sabor: 'clear', achou_modelo: false },
      ],
    },
  };
  await mandar(ctx.webhook, update(`/traduzir\nV500\n2 green apple`, { chat: GRUPO_TRADUCAO }));
  await new Promise(r => setTimeout(r, 250));

  const aviso = enviadas.find(e => e.text.includes('Não reconheci'));
  assert.ok(aviso, JSON.stringify(enviadas.map(e => e.text)));
  assert.ok(aviso.text.includes('2 S200 SLIM · grape ice'), aviso.text);
  assert.ok(aviso.text.includes('1 BC PRO 40k · clear'), aviso.text);
});

teste('lista sem item nenhum explica o uso', async (ctx) => {
  configTraducao();
  const [resp] = await mandar(ctx.webhook, update('/traduzir bom dia', { chat: GRUPO_TRADUCAO }));
  assert.ok(resp.text.includes('Não achei nenhum item'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_traduzir_lista').length, 0);
});

// --- Grupo dedicado: lista colada já basta --------------------------------

teste('lista solta no grupo de tradução é traduzida sem o comando', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = TRADUCAO_OK;
  await mandar(ctx.webhook, update(LISTA_FORNECEDOR, { chat: GRUPO_TRADUCAO }));
  await new Promise(r => setTimeout(r, 250));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_traduzir_lista').length, 1);
  assert.ok(enviadas.some(e => e.text.startsWith('```')), JSON.stringify(enviadas.map(e => e.text)));
});

// Item em bullet começa com "-": sem a rota da tradução vir antes, cairia
// direto na baixa de estoque.
teste('lista com marcador "-" não vira baixa de estoque', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = TRADUCAO_OK;
  await mandar(ctx.webhook, update('ICE KING 40k\n- 2 grape ice\n- 3 mint', { chat: GRUPO_TRADUCAO }));
  await new Promise(r => setTimeout(r, 250));

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0,
    'marcador "-" não podia virar baixa');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_traduzir_lista').length, 1);
});

teste('conversa solta no grupo de tradução é ignorada', async (ctx) => {
  configTraducao();
  await mandar(ctx.webhook, update('bom dia pessoal', { chat: GRUPO_TRADUCAO }), { esperaResposta: false });
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_traduzir_lista').length, 0);
  assert.strictEqual(enviadas.length, 0, JSON.stringify(enviadas));
});

teste('grupo de tradução não aceita baixa, entrada nem comprovante', async (ctx) => {
  configTraducao();
  const [baixa] = await mandar(ctx.webhook, update('+2 elfbar 30000 cherry', { chat: GRUPO_TRADUCAO }));
  assert.ok(baixa.text.includes('só para traduzir a lista'), baixa.text);

  const [foto] = await mandar(ctx.webhook, updateArquivo({ chat: GRUPO_TRADUCAO }));
  assert.ok(foto.text.includes('só para traduzir a lista'), foto.text);

  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  assert.strictEqual(chamadasGemini.length, 0);
});

teste('/traduzir vale no grupo de pedidos e no privado do dono', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = TRADUCAO_OK;

  await mandar(ctx.webhook, update('/traduzir\nV500\n2 green apple', { chat: GRUPO_PEDIDOS }));
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_traduzir_lista').length, 1);

  await mandar(ctx.webhook, update('/traduzir\nV500\n2 green apple', { chat: DONO, tipo: 'private' }));
  await new Promise(r => setTimeout(r, 200));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_traduzir_lista').length, 2);
});

teste('/traduzir é recusado no grupo de VENDAS', async (ctx) => {
  configTraducao();
  const [resp] = await mandar(ctx.webhook, update('/traduzir\nV500\n2 green apple'));
  assert.ok(resp.text.includes('grupo de tradução'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_traduzir_lista').length, 0);
});

teste('/setgrupotraducao grava a chave', async (ctx) => {
  respostas.bot_config_set = { status: 200, body: { ok: true } };
  const [resp] = await mandar(ctx.webhook, update('/setgrupotraducao', { chat: GRUPO_TRADUCAO }));
  const rpc = chamadas.filter(c => c.fn === 'bot_config_set');
  assert.strictEqual(rpc[0].body.p_key, 'telegram_grupo_traducao');
  assert.strictEqual(rpc[0].body.p_valor, String(GRUPO_TRADUCAO));
  assert.ok(resp.text.includes('Grupo de tradução definido'), resp.text);
});

teste('lista longa quebra em vários blocos, sem cortar item', async (ctx) => {
  const linhas = [];
  for (let i = 0; i < 200; i++) linhas.push(`+2 MODELO BEM COMPRIDO NUMERO ${i} Sabor Bem Comprido ${i}`);
  const blocos = ctx.mod.blocosCodigo(linhas);

  assert.ok(blocos.length > 1, `devia quebrar: ${blocos.length}`);
  for (const b of blocos) {
    assert.ok(b.length <= 4096, `passou de 4096: ${b.length}`);
    assert.ok(b.startsWith('```') && b.endsWith('```'), b.slice(0, 20));
  }
  // Nenhum item pode sumir nem ser cortado no meio.
  const juntos = blocos.join('\n').split('\n').filter(l => l.startsWith('+2 MODELO'));
  assert.strictEqual(juntos.length, 200);
});

teste('RPC de tradução ausente diz qual SQL falta', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = { status: 404, body: { message: 'Could not find the function' } };
  const [resp] = await mandar(ctx.webhook, update('/traduzir\nV500\n2 green apple', { chat: GRUPO_TRADUCAO }));
  assert.ok(resp.text.includes('bot_traduzir_lista'), resp.text);
  assert.ok(resp.text.includes('falta rodar o SQL'), resp.text);
});

// --- Lista espremida: vários sabores por linha ----------------------------
//
// Colando do WhatsApp pro Telegram as quebras de linha se perdem. É o formato
// que chega de verdade.

const LISTA_ESPREMIDA = [
  'S200 SLIM:',
  '2 grape ice 2 strawberry banana 2 pineapple mango 2 strawberry watermelon',
  'BC10k TOUCH: 2 blueberry watermelon 2 ruby raspberry 2 OMG 1 citrus grape',
  'V300:',
  '2 cactus lime soda 2 banana coconut watermelon',
].join('\n');

teste('lista espremida: vários sabores na mesma linha viram itens separados', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.parseListaTraducao(LISTA_ESPREMIDA), [
    { modelo: 'S200 SLIM', sabor: 'grape ice', qtd: 2 },
    { modelo: 'S200 SLIM', sabor: 'strawberry banana', qtd: 2 },
    { modelo: 'S200 SLIM', sabor: 'pineapple mango', qtd: 2 },
    { modelo: 'S200 SLIM', sabor: 'strawberry watermelon', qtd: 2 },
    { modelo: 'BC10k TOUCH', sabor: 'blueberry watermelon', qtd: 2 },
    { modelo: 'BC10k TOUCH', sabor: 'ruby raspberry', qtd: 2 },
    { modelo: 'BC10k TOUCH', sabor: 'OMG', qtd: 2 },
    { modelo: 'BC10k TOUCH', sabor: 'citrus grape', qtd: 1 },
    { modelo: 'V300', sabor: 'cactus lime soda', qtd: 2 },
    { modelo: 'V300', sabor: 'banana coconut watermelon', qtd: 2 },
  ]);
});

// O teste que o enunciado pede: espremido e um-por-linha têm que dar igual.
teste('espremida e um-item-por-linha dão exatamente o mesmo resultado', async (ctx) => {
  const porLinha = [
    'S200 SLIM:',
    '2 grape ice',
    '2 strawberry banana',
    '2 pineapple mango',
    '2 strawberry watermelon',
    'BC10k TOUCH:',
    '2 blueberry watermelon',
    '2 ruby raspberry',
    '2 OMG',
    '1 citrus grape',
    'V300:',
    '2 cactus lime soda',
    '2 banana coconut watermelon',
  ].join('\n');

  assert.deepStrictEqual(
    ctx.mod.parseListaTraducao(LISTA_ESPREMIDA),
    ctx.mod.parseListaTraducao(porLinha),
  );
});

teste('modelo junto dos itens na mesma linha, com dois-pontos', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.parseListaTraducao('BC10k TOUCH: 2 blueberry watermelon 2 OMG'), [
    { modelo: 'BC10k TOUCH', sabor: 'blueberry watermelon', qtd: 2 },
    { modelo: 'BC10k TOUCH', sabor: 'OMG', qtd: 2 },
  ]);
});

// O "+" faz parte do nome do primeiro sabor, não separa os itens.
teste('"2 peach + 2 cherry strazz" mantém o + no nome do sabor', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.parseListaTraducao('V500\n2 peach + 2 cherry strazz'), [
    { modelo: 'V500', sabor: 'peach +', qtd: 2 },
    { modelo: 'V500', sabor: 'cherry strazz', qtd: 2 },
  ]);
});

teste('sabor curto grudado no próximo número não junta os dois', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.parseListaTraducao('BC10k\n2 OMG 1 citrus grape'), [
    { modelo: 'BC10k', sabor: 'OMG', qtd: 2 },
    { modelo: 'BC10k', sabor: 'citrus grape', qtd: 1 },
  ]);
});

// Nome de modelo com número no meio não pode ser confundido com item: a regra
// é começar com número, não conter número.
teste('modelo com número no meio continua sendo modelo', async (ctx) => {
  for (const nome of ['BC10k TOUCH', 'V300 slim', 'ICE KING 40k']) {
    assert.deepStrictEqual(ctx.mod.parseListaTraducao(`${nome}\n2 grape ice`), [
      { modelo: nome, sabor: 'grape ice', qtd: 2 },
    ], nome);
  }
});

teste('formatação do Telegram não muda a leitura', async (ctx) => {
  const comAsterisco = ctx.mod.parseListaTraducao('*S200 SLIM:*\n2 grape ice 2 OMG');
  const sem = ctx.mod.parseListaTraducao('S200 SLIM:\n2 grape ice 2 OMG');
  assert.deepStrictEqual(comAsterisco, sem);
  assert.strictEqual(comAsterisco[0].modelo, 'S200 SLIM');
});

// "PROMOÇÃO: leve 10 por R$ 250" tem dois-pontos e viraria um modelo com um
// item de 10 unidades.
teste('recado com dois-pontos não vira modelo nem item', async (ctx) => {
  const itens = ctx.mod.parseListaTraducao(
    'V500:\n2 grape ice\n🔥 PROMOÇÃO: leve 10 por R$ 250\n📣 RECADOS: confira\n2 kiwi acai',
  );
  assert.deepStrictEqual(itens, [
    { modelo: 'V500', sabor: 'grape ice', qtd: 2 },
    { modelo: 'V500', sabor: 'kiwi acai', qtd: 2 },
  ]);
});

// A regex nova é global: sem instância nova por trecho, o lastIndex vazaria e
// a segunda linha começaria do meio.
teste('duas linhas de itens seguidas são lidas inteiras', async (ctx) => {
  assert.deepStrictEqual(
    ctx.mod.parseListaTraducao('V500\n2 grape ice 2 kiwi acai\n3 mint 1 blueberry'),
    [
      { modelo: 'V500', sabor: 'grape ice', qtd: 2 },
      { modelo: 'V500', sabor: 'kiwi acai', qtd: 2 },
      { modelo: 'V500', sabor: 'mint', qtd: 3 },
      { modelo: 'V500', sabor: 'blueberry', qtd: 1 },
    ],
  );
});

teste('lista espremida no grupo de tradução vai inteira pra RPC', async (ctx) => {
  configTraducao();
  respostas.bot_traduzir_lista = TRADUCAO_OK;
  await mandar(ctx.webhook, update(LISTA_ESPREMIDA, { chat: GRUPO_TRADUCAO }));
  await new Promise(r => setTimeout(r, 250));

  const rpc = chamadas.filter(c => c.fn === 'bot_traduzir_lista');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_itens.length, 10, 'os 10 itens têm que chegar na RPC');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

// --- Grupo de ATUALIZAÇÕES (tarefas) --------------------------------------

const GRUPO_ATUALIZACOES = -600;

function configTarefas({ grupo = GRUPO_ATUALIZACOES, msgFixada = null, pendentes = [] } = {}) {
  respostas.bot_tarefas_estado = (body) => ({
    status: 200,
    body: { ok: true, grupo: body.p_grupo ?? grupo, msg_fixada: body.p_msg_fixada ?? msgFixada },
  });
  respostas.bot_tarefa_lista = { status: 200, body: { ok: true, pendentes } };
}

const PENDENTES = [
  { id: 12, texto: 'Atualizar foto do V500 no site', criado_por: 'Dedé', criado_em: new Date().toISOString() },
  { id: 15, texto: 'Trocar banner', criado_por: 'Rod', criado_em: new Date().toISOString() },
];

// O webhook responde antes de terminar a fixada: espera a condição aparecer.
async function esperar(cond, ms = 2000) {
  const limite = Date.now() + ms;
  while (!cond() && Date.now() < limite) await new Promise(r => setTimeout(r, 10));
  assert.ok(cond(), 'condição não aconteceu a tempo');
}

teste('/nova anota, responde com o número e publica a lista fixada', async (ctx) => {
  configTarefas({ pendentes: PENDENTES });
  respostas.bot_tarefa_nova = { status: 200, body: { ok: true, id: 12, pendentes: 2 } };
  const [resp] = await mandar(ctx.webhook, update('/nova Atualizar foto do V500 no site', { chat: GRUPO_ATUALIZACOES, from: FUNCIONARIO, nome: 'Dedé Silva' }));

  const rpc = chamadas.filter(c => c.fn === 'bot_tarefa_nova');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_texto, 'Atualizar foto do V500 no site');
  assert.strictEqual(rpc[0].body.p_autor, 'Dedé');
  assert.strictEqual(rpc[0].body.p_autor_id, FUNCIONARIO);
  assert.strictEqual(resp.text, '📌 <b>Tarefa 12 anotada</b>\nAtualizar foto do V500 no site');
  assert.strictEqual(resp.parse_mode, 'HTML');

  await esperar(() => chamadasTelegram.some(c => c.metodo === 'pinChatMessage'));
  const fixada = chamadasTelegram.find(c => c.metodo === 'sendMessage' && c.body.text.startsWith('📋 <b>ATUALIZAÇÕES'));
  assert.ok(fixada, 'faltou mandar a lista');
  assert.strictEqual(fixada.body.chat_id, String(GRUPO_ATUALIZACOES));
  assert.strictEqual(fixada.body.disable_notification, true);
  assert.ok(fixada.body.text.startsWith('📋 <b>ATUALIZAÇÕES PENDENTES</b> (2)\n\n<b>12.</b> Atualizar foto do V500 no site\n<i>anotada hoje · Dedé</i>\n\n<b>15.</b> Trocar banner'), fixada.body.text);
  assert.strictEqual(fixada.body.parse_mode, 'HTML');
  assert.ok(fixada.body.text.endsWith('\n\n✅ Concluir: /feito 1   ➕ Nova: /nova texto'), fixada.body.text);
  const pin = chamadasTelegram.find(c => c.metodo === 'pinChatMessage');
  assert.strictEqual(pin.body.disable_notification, true);
  await esperar(() => chamadas.some(c => c.fn === 'bot_tarefas_estado' && c.body.p_msg_fixada));
  const grava = chamadas.find(c => c.fn === 'bot_tarefas_estado' && c.body.p_msg_fixada);
  assert.strictEqual(grava.body.p_msg_fixada, pin.body.message_id);
});

teste('/nova respondendo uma mensagem usa o texto dela', async (ctx) => {
  configTarefas();
  respostas.bot_tarefa_nova = { status: 200, body: { ok: true, id: 13, pendentes: 1 } };
  const upd = update('/nova', { chat: GRUPO_ATUALIZACOES, nome: 'Lucas' });
  upd.message.reply_to_message = { message_id: 1, caption: 'foto nova do Elfbar' };
  const [resp] = await mandar(ctx.webhook, upd);
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_tarefa_nova').body.p_texto, 'foto nova do Elfbar');
  assert.strictEqual(resp.text, '📌 <b>Tarefa 13 anotada</b>\nfoto nova do Elfbar');
});

teste('/nova sem texto e sem resposta explica o uso', async (ctx) => {
  configTarefas();
  const [resp] = await mandar(ctx.webhook, update('/nova', { chat: GRUPO_ATUALIZACOES }));
  assert.ok(resp.text.includes('/nova trocar foto'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_tarefa_nova').length, 0);
});

teste('/feito com vários números, vírgula e #; edita a fixada existente', async (ctx) => {
  configTarefas({ msgFixada: 777 });
  respostas.bot_tarefa_feito = { status: 200, body: {
    ok: true, concluidas: [{ id: 12, texto: 'Foto V500' }, { id: 15, texto: 'Banner' }], nao_encontradas: [18], pendentes: 0,
  } };
  const [resp] = await mandar(ctx.webhook, update('/feito 12, 15 #18', { chat: GRUPO_ATUALIZACOES, nome: 'Rod' }));
  assert.deepStrictEqual(chamadas.find(c => c.fn === 'bot_tarefa_feito').body.p_ids, [12, 15, 18]);
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_tarefa_feito').body.p_quem, 'Rod');
  assert.strictEqual(resp.text, [
    '✅ <b>Tarefa 12 concluída</b>\nFoto V500\n<i>por Rod</i>',
    '✅ <b>Tarefa 15 concluída</b>\nBanner\n<i>por Rod</i>',
    '⚠️ Não encontrei pendente: 18 (não existe ou já foi concluída)',
  ].join('\n\n'));

  await esperar(() => chamadasTelegram.some(c => c.metodo === 'editMessageText'));
  const edit = chamadasTelegram.find(c => c.metodo === 'editMessageText');
  assert.strictEqual(edit.body.message_id, 777);
  assert.strictEqual(edit.body.text, '✅ <b>Nenhuma atualização pendente</b>');
  assert.strictEqual(edit.body.parse_mode, 'HTML');
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(chamadasTelegram.filter(c => c.metodo === 'pinChatMessage').length, 0, 'editou: não devia fixar outra');
});

teste('fixada apagada: manda outra, fixa e grava o id novo', async (ctx) => {
  configTarefas({ msgFixada: 777, pendentes: PENDENTES });
  respostas.bot_tarefa_apagar = { status: 200, body: { ok: true, id: 15, texto: 'Banner', pendentes: 1 } };
  respostasTelegram.editMessageText = { status: 400, body: { ok: false, description: 'Bad Request: message to edit not found' } };
  const [resp] = await mandar(ctx.webhook, update('/apagar 15', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(resp.text, '🗑️ <b>Tarefa 15 apagada</b>\nBanner');
  await esperar(() => chamadas.some(c => c.fn === 'bot_tarefas_estado' && c.body.p_msg_fixada));
  const pin = await (async () => { await esperar(() => chamadasTelegram.some(c => c.metodo === 'pinChatMessage')); return chamadasTelegram.find(c => c.metodo === 'pinChatMessage'); })();
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_tarefas_estado' && c.body.p_msg_fixada).body.p_msg_fixada, pin.body.message_id);
});

teste('"message is not modified" conta como sucesso', async (ctx) => {
  configTarefas({ msgFixada: 777 });
  respostas.bot_tarefa_reabrir = { status: 200, body: { ok: true, id: 12, texto: 'Foto', pendentes: 1 } };
  respostasTelegram.editMessageText = { status: 400, body: { ok: false, description: 'Bad Request: message is not modified' } };
  const [resp] = await mandar(ctx.webhook, update('/reabrir 12', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(resp.text, '↩️ <b>Tarefa 12 reaberta</b>\nFoto');
  await esperar(() => chamadasTelegram.some(c => c.metodo === 'editMessageText'));
  await new Promise(r => setTimeout(r, 100));
  assert.strictEqual(chamadasTelegram.filter(c => c.metodo === 'sendMessage').length, 1, 'só a resposta, sem lista nova');
});

teste('/reabrir com erro do banco mostra o erro', async (ctx) => {
  configTarefas();
  respostas.bot_tarefa_reabrir = { status: 200, body: { ok: false, erro: 'tarefa não está concluída' } };
  const [resp] = await mandar(ctx.webhook, update('/reabrir 12', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(resp.text, '⚠️ Tarefa 12: tarefa não está concluída');
});

teste('comandos de tarefa são ignorados em outros grupos', async (ctx) => {
  configTarefas();
  await mandar(ctx.webhook, update('/nova teste', { chat: GRUPO_VENDAS }), { esperaResposta: false });
  await mandar(ctx.webhook, update('/lista', { chat: GRUPO_VENDAS }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0, JSON.stringify(enviadas));
  assert.strictEqual(chamadas.filter(c => c.fn.startsWith('bot_tarefa_')).length, 0);
});

teste('no grupo de atualizações, conversa e outros comandos são ignorados', async (ctx) => {
  configTarefas();
  await mandar(ctx.webhook, update('-1 Ignite 5500 Grape Ice', { chat: GRUPO_ATUALIZACOES }), { esperaResposta: false });
  await mandar(ctx.webhook, update('/estoque', { chat: GRUPO_ATUALIZACOES }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0, JSON.stringify(enviadas));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque' || c.fn === 'bot_ler_estoque').length, 0);
});

teste('/lista funciona no privado do dono', async (ctx) => {
  configTarefas({ pendentes: PENDENTES });
  const [resp] = await mandar(ctx.webhook, update('/lista', { chat: DONO, tipo: 'private' }));
  assert.ok(resp.text.startsWith('📋 <b>ATUALIZAÇÕES PENDENTES</b> (2)\n\n<b>12.</b> Atualizar foto do V500 no site\n<i>anotada hoje · Dedé</i>'), resp.text);
});

teste('/nova editada não cria tarefa de novo', async (ctx) => {
  configTarefas();
  const upd = update('/nova teste', { chat: GRUPO_ATUALIZACOES });
  upd.edited_message = upd.message; delete upd.message;
  await fetch(ctx.webhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(upd) });
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_tarefa_nova').length, 0);
});

teste('/instrucoes responde o texto combinado', async (ctx) => {
  configTarefas();
  const [resp] = await mandar(ctx.webhook, update('/instrucoes', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(resp.text, ctx.mod.INSTRUCOES_TAREFAS);
  assert.ok(resp.text.startsWith('📋 COMO USAR O GRUPO DE ATUALIZAÇÕES\n\n/nova <texto>'));
  assert.strictEqual(resp.parse_mode, undefined, 'texto puro: tarefa com _ ou * não pode quebrar');
});

teste('/feitas lista as concluídas com quem e quando', async (ctx) => {
  configTarefas();
  respostas.bot_tarefas_feitas = { status: 200, body: { ok: true, feitas: [
    { id: 9, texto: 'Foto', feito_por: 'Rod', feito_em: '2026-09-28T17:30:00Z' },
  ] } };
  const [resp] = await mandar(ctx.webhook, update('/feitas', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_tarefas_feitas').body.p_limite, 10);
  assert.strictEqual(resp.text, '📗 <b>ÚLTIMAS CONCLUÍDAS</b>\n\n<b>9.</b> Foto\n<i>Rod · 28/09 14:30</i>');
});

teste('/setgrupoatualizacoes: só o dono, e grava o grupo', async (ctx) => {
  configTarefas({ grupo: null });
  await mandar(ctx.webhook, update('/setgrupoatualizacoes', { chat: GRUPO_ATUALIZACOES, from: FUNCIONARIO }), { esperaResposta: false });
  assert.strictEqual(enviadas.length, 0);
  const [resp] = await mandar(ctx.webhook, update('/setgrupoatualizacoes', { chat: GRUPO_ATUALIZACOES }));
  const grava = chamadas.find(c => c.fn === 'bot_tarefas_estado' && c.body.p_grupo);
  assert.strictEqual(grava.body.p_grupo, GRUPO_ATUALIZACOES);
  assert.ok(resp.text.includes('Grupo de atualizações definido'), resp.text);
});

teste('lista fixada longa é cortada em 4096 com "... e mais X"', async (ctx) => {
  const muitas = [];
  for (let i = 1; i <= 300; i++) muitas.push({ id: i, texto: `Tarefa comprida número ${i} `.repeat(3), criado_por: 'Dedé', criado_em: '2026-09-27T12:00:00Z' });
  const txt = ctx.mod.textoFixada(muitas, '2026-09-29');
  assert.ok(txt.length <= 4096, `passou: ${txt.length}`);
  assert.ok(txt.startsWith('📋 <b>ATUALIZAÇÕES PENDENTES</b> (300)'));
  assert.ok(/<i>\.\.\. e mais \d+ \(use \/lista\)<\/i>\n\n✅ Concluir/.test(txt), txt.slice(-200));
  assert.ok(txt.includes('<b>1.</b> ') && txt.includes('<i>há 2 dias · Dedé</i>'), txt.slice(0, 300));
});

teste('haQuanto conta por dia em São Paulo', async (ctx) => {
  assert.strictEqual(ctx.mod.haQuanto('2026-09-29T02:00:00Z', '2026-09-29'), 'ontem'); // 23h do dia 28 em SP
  assert.strictEqual(ctx.mod.haQuanto('2026-09-29T15:00:00Z', '2026-09-29'), 'hoje');
  assert.strictEqual(ctx.mod.haQuanto('2026-09-26T15:00:00Z', '2026-09-29'), 'há 3 dias');
});

teste('lembrete diário: manda só quando o banco libera e tem pendente', async (ctx) => {
  configTarefas({ msgFixada: 777, pendentes: PENDENTES });
  respostas.bot_tarefas_lembrete = { status: 200, body: { ok: true, enviar: false, pendentes: 2 } };
  assert.strictEqual(await ctx.mod.enviarLembreteTarefas(), false);
  assert.strictEqual(enviadas.length, 0);

  respostas.bot_tarefas_lembrete = { status: 200, body: { ok: true, enviar: true, pendentes: 2 } };
  assert.strictEqual(await ctx.mod.enviarLembreteTarefas(), true);
  const msg = chamadasTelegram.find(c => c.metodo === 'sendMessage');
  assert.strictEqual(msg.body.chat_id, String(GRUPO_ATUALIZACOES));
  assert.ok(msg.body.text.startsWith('☀️ <b>Bom dia!</b> Tem 2 atualizações esperando:\n\n<b>12.</b> '), msg.body.text);
  assert.strictEqual(msg.body.parse_mode, 'HTML');
});

teste('lembrete sem grupo cadastrado não gasta o envio do dia', async (ctx) => {
  configTarefas({ grupo: null });
  assert.strictEqual(await ctx.mod.enviarLembreteTarefas(), false);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_tarefas_lembrete').length, 0);
});

// Id crescente por chamada, como o banco faria.
function novaComIds(primeiro = 20) {
  let id = primeiro;
  respostas.bot_tarefa_nova = () => ({ status: 200, body: { ok: true, id: id++, pendentes: 1 } });
}

teste('/nova com várias linhas vira uma tarefa por linha, fixada uma vez', async (ctx) => {
  configTarefas({ msgFixada: 777 });
  novaComIds(20);
  const texto = '/nova tarefa um\n/nova@Bot015 tarefa dois\n\n- tarefa três\n• quatro\n* cinco\n1. seis\n2) sete\n# oito\n   ';
  const [resp] = await mandar(ctx.webhook, update(texto, { chat: GRUPO_ATUALIZACOES }));

  const textos = chamadas.filter(c => c.fn === 'bot_tarefa_nova').map(c => c.body.p_texto);
  assert.deepStrictEqual(textos, ['tarefa um', 'tarefa dois', 'tarefa três', 'quatro', 'cinco', 'seis', 'sete', 'oito']);
  assert.strictEqual(resp.text, [
    '📌 <b>8 tarefas anotadas</b>',
    '<b>20.</b> tarefa um', '<b>21.</b> tarefa dois', '<b>22.</b> tarefa três', '<b>23.</b> quatro',
    '<b>24.</b> cinco', '<b>25.</b> seis', '<b>26.</b> sete', '<b>27.</b> oito',
  ].join('\n'));
  await esperar(() => chamadasTelegram.some(c => c.metodo === 'editMessageText'));
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(chamadasTelegram.filter(c => c.metodo === 'editMessageText').length, 1, 'fixada só uma vez');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_tarefa_lista').length, 1);
});

teste('/nova de uma linha continua com a resposta de sempre', async (ctx) => {
  configTarefas();
  novaComIds(12);
  const [resp] = await mandar(ctx.webhook, update('/nova 2.5k de estoque no site', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(resp.text, '📌 <b>Tarefa 12 anotada</b>\n2.5k de estoque no site');
});

teste('/nova respondendo mensagem de várias linhas cria uma por linha', async (ctx) => {
  configTarefas();
  novaComIds(30);
  const upd = update('/nova', { chat: GRUPO_ATUALIZACOES });
  upd.message.reply_to_message = { message_id: 1, text: '1) foto V500\n2) banner\n\n3) preço Elfbar' };
  const [resp] = await mandar(ctx.webhook, upd);
  assert.deepStrictEqual(chamadas.filter(c => c.fn === 'bot_tarefa_nova').map(c => c.body.p_texto), ['foto V500', 'banner', 'preço Elfbar']);
  assert.ok(resp.text.startsWith('📌 <b>3 tarefas anotadas</b>\n<b>30.</b> foto V500'), resp.text);
});

teste('/nova com mais de 20 linhas cria as 20 primeiras e avisa', async (ctx) => {
  configTarefas();
  novaComIds(1);
  const linhas = [];
  for (let i = 1; i <= 23; i++) linhas.push(`item ${i}`);
  const [resp] = await mandar(ctx.webhook, update('/nova ' + linhas.join('\n'), { chat: GRUPO_ATUALIZACOES }));
  const rpc = chamadas.filter(c => c.fn === 'bot_tarefa_nova');
  assert.strictEqual(rpc.length, 20);
  assert.strictEqual(rpc[19].body.p_texto, 'item 20');
  assert.ok(resp.text.startsWith('📌 <b>20 tarefas anotadas</b>'), resp.text);
  assert.ok(resp.text.includes('3 linhas ficaram de fora'), resp.text);
});

teste('/nova com falha no meio diz quais entraram', async (ctx) => {
  configTarefas();
  let n = 0;
  respostas.bot_tarefa_nova = () => (++n === 2
    ? { status: 200, body: { ok: false, erro: 'texto vazio' } }
    : { status: 200, body: { ok: true, id: 40 + n, pendentes: 1 } });
  const [resp] = await mandar(ctx.webhook, update('/nova a\nb\nc', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_tarefa_nova').length, 2, 'para na primeira falha');
  assert.strictEqual(resp.text, '📌 <b>Tarefa 41 anotada</b>\na\n\n⚠️ 2 não foram anotadas: texto vazio');
});

// Texto digitado pela equipe com caracteres especiais: < > & viram código do
// HTML; * e _ passam como estão (não são especiais no HTML do Telegram).
const TEXTO_ESPECIAL = 'Preço <R$ 50> & *promo* _nova_ <b>x</b>';
const TEXTO_ESPECIAL_HTML = 'Preço &lt;R$ 50&gt; &amp; *promo* _nova_ &lt;b&gt;x&lt;/b&gt;';

teste('escHtml troca só & < >', async (ctx) => {
  assert.strictEqual(ctx.mod.escHtml(TEXTO_ESPECIAL), TEXTO_ESPECIAL_HTML);
  assert.strictEqual(ctx.mod.escHtml('a &amp; b'), 'a &amp;amp; b', 'escapa de novo: o texto é literal');
});

teste('tarefa com < > & * _ não quebra /nova, /lista, /feito, /feitas e a fixada', async (ctx) => {
  const pend = [{ id: 7, texto: TEXTO_ESPECIAL, criado_por: 'Dé<b>', criado_em: new Date().toISOString() }];
  configTarefas({ pendentes: pend });
  respostas.bot_tarefa_nova = { status: 200, body: { ok: true, id: 7, pendentes: 1 } };
  const [nova] = await mandar(ctx.webhook, update(`/nova ${TEXTO_ESPECIAL}`, { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_tarefa_nova').body.p_texto, TEXTO_ESPECIAL, 'o banco recebe o texto cru');
  assert.strictEqual(nova.text, `📌 <b>Tarefa 7 anotada</b>\n${TEXTO_ESPECIAL_HTML}`);

  await esperar(() => chamadasTelegram.some(c => c.metodo === 'pinChatMessage'));
  const fixada = chamadasTelegram.find(c => c.metodo === 'sendMessage' && c.body.text.startsWith('📋'));
  assert.ok(fixada.body.text.includes(`<b>7.</b> ${TEXTO_ESPECIAL_HTML}\n<i>anotada hoje · Dé&lt;b&gt;</i>`), fixada.body.text);

  enviadas.length = 0;
  const [lista] = await mandar(ctx.webhook, update('/lista', { chat: GRUPO_ATUALIZACOES }));
  assert.ok(lista.text.includes(TEXTO_ESPECIAL_HTML), lista.text);

  respostas.bot_tarefa_feito = { status: 200, body: { ok: true, concluidas: [{ id: 7, texto: TEXTO_ESPECIAL }], nao_encontradas: [], pendentes: 0 } };
  const [feito] = await mandar(ctx.webhook, update('/feito 7', { chat: GRUPO_ATUALIZACOES, nome: 'R&D' }));
  assert.strictEqual(feito.text, `✅ <b>Tarefa 7 concluída</b>\n${TEXTO_ESPECIAL_HTML}\n<i>por R&amp;D</i>`);

  respostas.bot_tarefas_feitas = { status: 200, body: { ok: true, feitas: [{ id: 7, texto: TEXTO_ESPECIAL, feito_por: 'R&D', feito_em: '2026-10-05T13:00:00Z' }] } };
  const [feitas] = await mandar(ctx.webhook, update('/feitas', { chat: GRUPO_ATUALIZACOES }));
  assert.strictEqual(feitas.text, `📗 <b>ÚLTIMAS CONCLUÍDAS</b>\n\n<b>7.</b> ${TEXTO_ESPECIAL_HTML}\n<i>R&amp;D · 05/10 10:00</i>`);

  // Nenhum "<" cru sobrou fora das tags que o bot pôs.
  for (const m of chamadasTelegram.filter(c => c.body.parse_mode === 'HTML')) {
    const semTags = m.body.text.replace(/<\/?[bi]>/g, '');
    assert.ok(!/[<>]/.test(semTags), `HTML com < ou > cru: ${m.body.text}`);
    assert.ok(!/&(?!amp;|lt;|gt;)/.test(semTags), `& sem escapar: ${m.body.text}`);
  }
});

teste('se o Telegram recusar o HTML, manda o mesmo texto sem formatação', async (ctx) => {
  configTarefas();
  respostasTelegram.sendMessage = (body) => body.parse_mode === 'HTML'
    ? { status: 400, body: { ok: false, description: "Bad Request: can't parse entities" } }
    : { status: 200, body: { ok: true, result: { message_id: 1 } } };
  respostas.bot_tarefa_nova = { status: 200, body: { ok: true, id: 9, pendentes: 1 } };
  await mandar(ctx.webhook, update('/nova a < b', { chat: GRUPO_ATUALIZACOES }));
  await esperar(() => chamadasTelegram.some(c => c.metodo === 'sendMessage' && !c.body.parse_mode));
  const puro = chamadasTelegram.find(c => c.metodo === 'sendMessage' && !c.body.parse_mode);
  assert.strictEqual(puro.body.text, '📌 Tarefa 9 anotada\na < b');
});

teste('/instrucoes explica o /nova de várias linhas', async (ctx) => {
  configTarefas();
  const [resp] = await mandar(ctx.webhook, update('/instrucoes', { chat: GRUPO_ATUALIZACOES }));
  assert.ok(resp.text.includes(
    '/nova <texto> → anota uma tarefa. Ex: /nova trocar foto do V500 no site\nVárias de uma vez: uma por linha, no mesmo /nova\nResponder uma mensagem'), resp.text);
});

// --- /troca --------------------------------------------------------------

function trocaOk(model, flavor, qty, before, id) {
  return { input: `${model} ${flavor}`, status: 'ok', direction: 'troca', qty,
    model, flavor, stock_before: before, stock_after: before - qty, troca_id: id };
}

teste('fora de linha: modelo desativado avisa e não lança', async (ctx) => {
  const m = ctx.mod.mapResultado({ input: 'oxbar 10000 x', status: 'nao_encontrado', fora_de_linha: 'Oxbar 10000' }, 'baixa');
  assert.strictEqual(m.ok, false);
  assert.ok(/modelo fora de linha \(Oxbar 10000\)/.test(m.msg));
  assert.strictEqual(ctx.mod.mapResultado({ input: 'abc', status: 'nao_encontrado' }, 'baixa').msg, 'Produto não encontrado: "abc"');
});

teste('parseTroca: motivo na primeira linha, no item, "outro" com detalhe e jeito antigo', async (ctx) => {
  const p = ctx.mod.parseTroca;
  assert.deepStrictEqual(p('/troca defeito\n1 Ignite V50 Grape'),
    { motivo: 'defeito', detalhe: null, itens: [{ produto: 'Ignite V50 Grape', qty: 1 }], invalidas: [] });
  assert.deepStrictEqual(p('/troca 1 Ignite V50 Grape com defeito').itens, [{ produto: 'Ignite V50 Grape', qty: 1 }]);
  assert.strictEqual(p('/troca 1 Ignite V50 Grape com defeito').motivo, 'defeito');
  const o = p('/troca outro: cliente não gostou do sabor\n2 Elfbar 40000 Ice King Miami Mint');
  assert.strictEqual(o.motivo, 'outro');
  assert.strictEqual(o.detalhe, 'cliente não gostou do sabor');
  assert.deepStrictEqual(o.itens, [{ produto: 'Elfbar 40000 Ice King Miami Mint', qty: 2 }]);
  const antigo = p('/consignado troca\n1 Ignite V50 Grape');
  assert.strictEqual(antigo.motivo, null);
  assert.deepStrictEqual(antigo.itens, [{ produto: 'Ignite V50 Grape', qty: 1 }]);
  assert.deepStrictEqual(p('/consignado 1 Ignite V50 Grape troca').itens, [{ produto: 'Ignite V50 Grape', qty: 1 }]);
  // motivo livre com várias palavras na primeira linha
  assert.deepStrictEqual(p('/troca ENTREGA ERRADA MOTOBOY\n-1 elfbar 10000 touch miami mint'),
    { motivo: 'outro', detalhe: 'ENTREGA ERRADA MOTOBOY', itens: [{ produto: 'elfbar 10000 touch miami mint', qty: 1 }], invalidas: [] });
  const d = p('/troca defeito tela apagada\n1 Ignite V50 Grape');
  assert.strictEqual(d.motivo, 'defeito');
  assert.strictEqual(d.detalhe, 'tela apagada');
});

teste('/troca defeito: chama bot_troca com o motivo e não faz baixa de venda', async (ctx) => {
  respostas.bot_troca = { status: 200, body: { resultados: [trocaOk('Ignite V50', 'Grape', 1, 5, 7)], ids: [7] } };
  const [resp] = await mandar(ctx.webhook, update('/troca defeito\n1 Ignite V50 Grape'));
  mostrar('TROCA DEFEITO', resp.text);
  const rpc = chamadas.filter(c => c.fn === 'bot_troca');
  assert.strictEqual(rpc.length, 1);
  assert.deepStrictEqual(rpc[0].body.p_items, [{ produto: 'Ignite V50 Grape', qty: 1 }]);
  assert.strictEqual(rpc[0].body.p_motivo, 'defeito');
  assert.strictEqual(rpc[0].body.p_origem, 'troca');
  assert.strictEqual(resp.text, '↩️ *Troca* (defeito)\n• 1x Ignite V50 – Grape (estoque 5 → 4)\n_Não conta como venda nem comissão._');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque' || c.fn === 'bot_consignado').length, 0);
});

teste('/troca sem motivo: pergunta, e a resposta à pergunta grava o motivo', async (ctx) => {
  respostas.bot_troca = { status: 200, body: { resultados: [trocaOk('Ignite V50', 'Grape', 1, 5, 9)], ids: [9] } };
  respostas.bot_troca_motivo = { status: 200, body: { ok: true, atualizadas: 1, motivo: 'outro' } };
  const [resp] = await mandar(ctx.webhook, update('/troca\n1 Ignite V50 Grape'));
  mostrar('TROCA SEM MOTIVO', resp.text);
  assert.ok(resp.text.includes('Qual foi o motivo?'), resp.text);
  const pergunta = chamadasTelegram.filter(c => c.metodo === 'sendMessage').pop();
  assert.ok(pergunta.body.text.includes('Qual foi o motivo?'));
  const idPergunta = ultimoMsgIdTelegram;
  const upd = update('outro: cliente quis outro sabor');
  upd.message.reply_to_message = { message_id: idPergunta };
  const [ok] = await mandar(ctx.webhook, upd);
  mostrar('MOTIVO SALVO', ok.text);
  const m = chamadas.find(c => c.fn === 'bot_troca_motivo').body;
  assert.deepStrictEqual(m.p_ids, [9]);
  assert.strictEqual(m.p_motivo, 'outro');
  assert.strictEqual(m.p_detalhe, 'cliente quis outro sabor');
  assert.ok(ok.text.startsWith('✅ Motivo da troca salvo: *outro*'), ok.text);
});

teste('/consignado com a palavra troca vira troca (origem consignado); sem a palavra continua consignado', async (ctx) => {
  respostas.bot_troca = { status: 200, body: { resultados: [trocaOk('Ignite V50', 'Grape', 1, 5, 11)], ids: [11] } };
  await mandar(ctx.webhook, update('/consignado troca defeito\n1 Ignite V50 Grape'));
  const t = chamadas.filter(c => c.fn === 'bot_troca');
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0].body.p_origem, 'consignado');
  assert.strictEqual(t[0].body.p_motivo, 'defeito');
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_consignado').length, 0);
  respostas.bot_consignado = { status: 200, body: { resultados: [consignadoOk('Ignite V50', 'Grape', 2, 5)] } };
  await mandar(ctx.webhook, update('/consignado 2 Ignite V50 Grape'));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_consignado').length, 1);
});

teste('/troca fora dos grupos de vendas e reposição é recusado', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, updateFat('/troca defeito\n1 Ignite V50 Grape'));
  assert.ok(resp.text.includes('O /troca é no grupo de VENDAS ou de REPOSIÇÃO'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_troca').length, 0);
});

// --- /correção --------------------------------------------------------------

const VENDAS_CORRECAO = [
  { sale_id: 'v-2', hora: '14:32', itens: '2x Ignite V55 Grape Ice', vendedor: 'Gabriel', atacado: false },
  { sale_id: 'v-1', hora: '11:05', itens: '1x Elfbar 30000 Cherry', vendedor: 'Gabriel', atacado: false },
];

teste('/correção sozinho lista as vendas numeradas e não muda nada', async (ctx) => {
  respostas.bot_correcao_lista = { status: 200, body: { ok: true, socio: false, vendas: VENDAS_CORRECAO } };
  const [resp] = await mandar(ctx.webhook, update('/correção'));
  mostrar('CORREÇÃO LISTA', resp.text);
  assert.ok(resp.text.includes('*1.* 14:32 — 2x Ignite V55 Grape Ice'), resp.text);
  assert.ok(resp.text.includes('*2.* 11:05 — 1x Elfbar 30000 Cherry'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_correcao_desfazer').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('/correção N desfaz pelo id da lista (sem acento também vale)', async (ctx) => {
  respostas.bot_correcao_lista = { status: 200, body: { ok: true, socio: false, vendas: VENDAS_CORRECAO } };
  respostas.bot_correcao_desfazer = { status: 200, body: { ok: true, hora: '11:05', itens: '1x Elfbar 30000 Cherry', unidades: 1, modelos: [{ modelo: 'Elfbar 30000', qtd: 1 }] } };
  await mandar(ctx.webhook, update('/correção'));
  const [resp] = await mandar(ctx.webhook, update('/correcao 2'));
  mostrar('CORREÇÃO DESFEITA', resp.text);
  const rpc = chamadas.filter(c => c.fn === 'bot_correcao_desfazer');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_sale_id, 'v-1');
  assert.ok(resp.text.startsWith('↩️ *Venda das 11:05 desfeita*'), resp.text);
  assert.ok(resp.text.includes('1 item voltou pro estoque'), resp.text);
});

teste('/correção N sem lista aberta pede a lista; número fora da lista avisa', async (ctx) => {
  const [semLista] = await mandar(ctx.webhook, update('/correção 1'));
  assert.ok(semLista.text.includes('Mande `/correção` primeiro'), semLista.text);
  respostas.bot_correcao_lista = { status: 200, body: { ok: true, socio: false, vendas: VENDAS_CORRECAO } };
  await mandar(ctx.webhook, update('/correção'));
  const [fora] = await mandar(ctx.webhook, update('/correção 5'));
  assert.ok(fora.text.includes('Não existe o número 5'), fora.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_correcao_desfazer').length, 0);
});

teste('/correção: erro do banco (ex.: venda de outro vendedor) chega ao vendedor', async (ctx) => {
  respostas.bot_correcao_lista = { status: 200, body: { ok: true, socio: false, vendas: VENDAS_CORRECAO } };
  respostas.bot_correcao_desfazer = { status: 200, body: { ok: false, erro: 'Você só pode desfazer as suas vendas.' } };
  await mandar(ctx.webhook, update('/correção'));
  const [resp] = await mandar(ctx.webhook, update('/correção 1'));
  assert.ok(resp.text.includes('Você só pode desfazer as suas vendas.'), resp.text);
});

teste('/correção fora do grupo de vendas é recusado', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, updateFat('/correção'));
  assert.ok(resp.text.includes('O /correção é no grupo de VENDAS'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_correcao_lista').length, 0);
});

// --- revisão do grupo de vendas (nov/2026) ----------------------------------

teste('mensagem EDITADA não refaz a baixa (só avisa)', async (ctx) => {
  const u = update('-1 Ignite 5500 Grape Ice');
  u.edited_message = u.message; delete u.message;
  const antes = enviadas.length;
  await mandar(ctx.webhook, u, { esperaResposta: false });
  const resp = enviadas.slice(antes).pop();
  assert.ok(resp && resp.text.includes('Editar a mensagem não muda nada'), resp && resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('1ª linha de texto e baixa embaixo: a baixa entra (texto ignorado)', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [{
    status: 'ok', direction: 'baixa', model: 'Ignite 5500', flavor: 'Grape Ice', qty: 1, stock_after: 7 }] } };
  await mandar(ctx.webhook, update('Venda balcão\n-1 Ignite 5500 Grape Ice'));
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.deepStrictEqual(rpc[0].body.p_items, [{ produto: 'Ignite 5500 Grape Ice', qty: -1 }]);
});

teste('foto com legenda livre ("pix do João") é lida como comprovante', async (ctx) => {
  configComFaturamento();
  respostaGemini = { status: 200, body: geminiJson({ valor: 80, codigo: 'E999', pago_em: '2026-09-15T16:42:00', pagador: 'João', banco: 'Nubank', confianca: 'alta' }) };
  respostas.bot_comprovante_registrar = REGISTRO_OK;
  await mandar(ctx.webhook, updateArquivoDe({ caption: 'pix do João' }, GABRIEL));
  assert.strictEqual(chamadasGemini.length, 1);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 1);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('resumo das 3h usa as vendas do banco (sobrevive a reinício)', async (ctx) => {
  respostas.bot_vendas_dia = { status: 200, body: { ok: true, modelos: [{ modelo: 'Ignite V55', qtd: 4 }, { modelo: 'Elfbar 30000', qtd: 1 }] } };
  respostas.bot_comissao = { status: 200, body: { ok: true, mes: '01/11 → 30/11', unidades_hoje: 5, unidades_mes: 50, taxa_atual: 2.5, comissao: 125 } };
  await ctx.mod.enviarResumoVendas('2026-11-09');
  const r = enviadas.find(e => String(e.chat_id) === String(GRUPO_VENDAS));
  assert.ok(r.text.includes('Ignite V55 — 4 un'), r.text);
  assert.ok(r.text.includes('Total: *5*'), r.text);
  assert.strictEqual(chamadas.find(c => c.fn === 'bot_vendas_dia').body.p_dia, '2026-11-09');
});

// --- /consignado ---------------------------------------------------------

function consignadoOk(model, flavor, qty, before) {
  return { input: `${model} ${flavor}`, status: 'ok', direction: 'consignado', qty,
    model, flavor, stock_before: before, stock_after: before - qty };
}

teste('/consignado com um item: chama bot_consignado com qty positiva e responde', async (ctx) => {
  respostas.bot_consignado = { status: 200, body: { resultados: [consignadoOk('Ignite V50', 'Grape', 2, 5)], resumo: {} } };
  const [resp] = await mandar(ctx.webhook, update('/consignado 2 Ignite V50 Grape'));
  mostrar('CONSIGNADO 1 ITEM', resp.text);
  const rpc = chamadas.filter(c => c.fn === 'bot_consignado');
  assert.strictEqual(rpc.length, 1);
  assert.deepStrictEqual(rpc[0].body.p_items, [{ produto: 'Ignite V50 Grape', qty: 2 }]);
  assert.strictEqual(rpc[0].body.p_pessoa, null);
  assert.strictEqual(resp.text, '📦 *Consignado*\n• 2x Ignite V50 – Grape (estoque 5 → 3)\n_Não conta como venda nem comissão._');
  // Não é venda: nada de baixa, comissão ou contador do resumo.
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('/consignado pra João com vários itens, no grupo de REPOSIÇÃO', async (ctx) => {
  respostas.bot_consignado = { status: 200, body: { resultados: [
    consignadoOk('Ignite V50', 'Grape', 2, 5), consignadoOk('Elfbar 40000 Ice King', 'Miami Mint', 1, 4)] } };
  const [resp] = await mandar(ctx.webhook, update(
    '/consignado pra João\n2 Ignite V50 Grape\n1 Elfbar 40000 Ice King Miami Mint', { chat: GRUPO_REPOSICAO }));
  mostrar('CONSIGNADO VÁRIOS (pra João)', resp.text);
  const body = chamadas.find(c => c.fn === 'bot_consignado').body;
  assert.strictEqual(body.p_pessoa, 'João');
  assert.deepStrictEqual(body.p_items, [
    { produto: 'Ignite V50 Grape', qty: 2 }, { produto: 'Elfbar 40000 Ice King Miami Mint', qty: 1 }]);
  assert.ok(resp.text.startsWith('📦 *Consignado* (pra João)\n• 2x Ignite V50 – Grape (estoque 5 → 3)\n• 1x Elfbar 40000 Ice King – Miami Mint (estoque 4 → 3)'), resp.text);
  // Reposição não confunde com entrada nem baixa.
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('"para" e "p/" também marcam a pessoa', async (ctx) => {
  assert.strictEqual(ctx.mod.parseConsignado('/consignado para Maria Clara\n1 X Y').pessoa, 'Maria Clara');
  assert.strictEqual(ctx.mod.parseConsignado('/consignado p/ Zé\n1 X Y').pessoa, 'Zé');
  assert.strictEqual(ctx.mod.parseConsignado('/consignado 2 Ignite V50 Grape').pessoa, null);
});

teste('/consignado: produto que não existe e estoque insuficiente usam as mensagens da baixa', async (ctx) => {
  respostas.bot_consignado = { status: 200, body: { resultados: [
    { input: 'Produto Fantasma', status: 'nao_encontrado' },
    { input: 'Ignite V50 Grape', status: 'estoque_insuficiente', model: 'Ignite V50', flavor: 'Grape', qty: 9, stock_before: 3 },
  ] } };
  const [resp] = await mandar(ctx.webhook, update('/consignado\n1 Produto Fantasma\n9 Ignite V50 Grape'));
  mostrar('CONSIGNADO COM ERROS', resp.text);
  assert.ok(resp.text.includes('❌ Produto não encontrado: "Produto Fantasma"'), resp.text);
  assert.ok(resp.text.includes('❌ Ignite V50 – Grape sem estoque suficiente (tem 3, pediu 9)'), resp.text);
  assert.ok(resp.text.endsWith('_Nada foi tirado do estoque._'), resp.text);
});

teste('/consignado com um ok e um erro avisa os dois', async (ctx) => {
  respostas.bot_consignado = { status: 200, body: { resultados: [
    consignadoOk('Ignite V50', 'Grape', 2, 5),
    { input: 'elfbar', status: 'ambiguo', matches: [{ model: 'Elfbar 30000', flavor: 'Cherry' }, { model: 'Elfbar 40000', flavor: 'Cherry' }] },
  ] } };
  const [resp] = await mandar(ctx.webhook, update('/consignado\n2 Ignite V50 Grape\n1 elfbar'));
  assert.ok(resp.text.includes('• 2x Ignite V50 – Grape (estoque 5 → 3)'), resp.text);
  assert.ok(resp.text.includes('mais de um match para "elfbar"'), resp.text);
  assert.ok(resp.text.endsWith('_Não conta como venda nem comissão._'), resp.text);
});

teste('/consignado sem item explica o uso e não chama o banco', async (ctx) => {
  const [resp] = await mandar(ctx.webhook, update('/consignado pra João'));
  assert.ok(resp.text.includes('Uso: `/consignado 2 Ignite V50 Grape`'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_consignado').length, 0);
});

teste('/consignado fora de VENDAS/REPOSIÇÃO é recusado', async (ctx) => {
  configComPedidos();
  const [resp] = await mandar(ctx.webhook, update('/consignado 2 Ignite V50 Grape', { chat: GRUPO_PEDIDOS }));
  assert.ok(resp.text.includes('grupo de VENDAS ou de REPOSIÇÃO'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_consignado').length, 0);
});

teste('/consignado sem a função no banco diz qual SQL falta', async (ctx) => {
  respostas.bot_consignado = { status: 404, body: { message: 'Could not find the function' } };
  const [resp] = await mandar(ctx.webhook, update('/consignado 2 Ignite V50 Grape'));
  assert.ok(resp.text.includes('bot_consignado'), resp.text);
});

// --- Runner ----------------------------------------------------------------

// --- Ritmo do mês (média de pods/dia na mensagem de comissão) ---------------
const RITMO_NOV = {
  ok: true, pessoal: true, vendedor: 'Rodrigo', mes: '01/11 → 30/11',
  unidades_mes: 30, unidades_hoje: 5, unidades_varejo: 30, unidades_atacado: 0,
  taxa_atual: 2, comissao: 60, time_unidades_mes: 48, time_unidades_hoje: 8,
  faltam_para_proxima: 352, proxima_taxa: 2.5, fecha_hoje: false,
};

teste('ritmo: meio do mês, com o vendedor, a equipe, a projeção e a faixa', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.blocoRitmo(RITMO_NOV, '2026-11-04'), [
    '',
    '📈 *Ritmo do mês* (dia 4 de 30)',
    'Rodrigo: 7,5 pods/dia',
    'Equipe: 12,0 pods/dia',
    'No ritmo atual, a equipe fecha o mês com ~360 pods',
    // 352 pods em 27 dias (do dia 4 ao 30, contando hoje).
    '🎯 Para a próxima faixa (400 pods): faltam 352, ou 13,0 pods/dia até o fim do mês',
  ]);
});

teste('ritmo: no dia 1 a média é o próprio dia', async (ctx) => {
  const b = ctx.mod.blocoRitmo({ ...RITMO_NOV, unidades_mes: 6, time_unidades_mes: 10, faltam_para_proxima: 390 }, '2026-11-01');
  assert.strictEqual(b[1], '📈 *Ritmo do mês* (dia 1 de 30)');
  assert.ok(b.includes('Rodrigo: 6,0 pods/dia'), b.join('\n'));
  assert.ok(b.includes('Equipe: 10,0 pods/dia'), b.join('\n'));
  assert.ok(b.includes('No ritmo atual, a equipe fecha o mês com ~300 pods'), b.join('\n'));
  assert.ok(b.includes('🎯 Para a próxima faixa (400 pods): faltam 390, ou 13,0 pods/dia até o fim do mês'), b.join('\n'));
});

teste('ritmo: no último dia tudo que falta cabe em hoje', async (ctx) => {
  const b = ctx.mod.blocoRitmo({ ...RITMO_NOV, unidades_mes: 180, time_unidades_mes: 390, faltam_para_proxima: 10 }, '2026-11-30');
  assert.strictEqual(b[1], '📈 *Ritmo do mês* (dia 30 de 30)');
  assert.ok(b.includes('Rodrigo: 6,0 pods/dia'), b.join('\n'));
  assert.ok(b.includes('Equipe: 13,0 pods/dia'), b.join('\n'));
  assert.ok(b.includes('No ritmo atual, a equipe fecha o mês com ~390 pods'), b.join('\n'));
  assert.ok(b.includes('🎯 Para a próxima faixa (400 pods): faltam 10, ou 10,0 pods/dia até o fim do mês'), b.join('\n'));
});

teste('ritmo: na faixa máxima não fala em próxima faixa', async (ctx) => {
  const b = ctx.mod.blocoRitmo({ ...RITMO_NOV, faltam_para_proxima: null, proxima_taxa: null }, '2026-11-04');
  assert.strictEqual(b[b.length - 1], '🔥 Equipe na faixa máxima');
  assert.ok(!b.join('\n').includes('próxima faixa'), b.join('\n'));
});

teste('ritmo: sócio vê uma linha por vendedor; sem p_meta e restrito, só a equipe', async (ctx) => {
  const time = { ok: true, mes: '01/11 → 30/11', unidades_mes: 48, unidades_hoje: 8, taxa_atual: 2, comissao: 96, faltam_para_proxima: 352, proxima_taxa: 2.5 };
  const socio = ctx.mod.blocoRitmo({ ...time, vendedores: [{ nome: 'Rodrigo', unidades_mes: 30 }, { nome: 'Gabriel', unidades_mes: 18 }] }, '2026-11-04');
  assert.ok(socio.includes('Rodrigo: 7,5 pods/dia') && socio.includes('Gabriel: 4,5 pods/dia'), socio.join('\n'));
  const soTime = ctx.mod.blocoRitmo(time, '2026-11-04');
  assert.ok(soTime.includes('Equipe: 12,0 pods/dia') && soTime.length === 5, soTime.join('\n'));
  const restrito = ctx.mod.blocoRitmo({ ...time, restrito: true, unidades_mes: undefined, time_unidades_mes: 48 }, '2026-11-04');
  assert.ok(restrito.includes('Equipe: 12,0 pods/dia') && restrito.length === 5, restrito.join('\n'));
});

teste('ritmo: fora do período da resposta não sai bloco', async (ctx) => {
  assert.deepStrictEqual(ctx.mod.blocoRitmo(RITMO_NOV, '2026-12-01'), []);
  assert.deepStrictEqual(ctx.mod.blocoRitmo({ ...RITMO_NOV, mes: 'sem período' }, '2026-11-04'), []);
});

teste('ritmo: entra no fim do /comissao de hoje, sem mudar o que já existia', async (ctx) => {
  const hoje = ctx.mod.hojeISO();
  const [ano, m] = hoje.split('-').map(Number);
  const ultimo = new Date(Date.UTC(ano, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  const d = { ...RITMO_NOV, mes: `01/${mm} → ${ultimo}/${mm}` };
  respostas.bot_comissao = { status: 200, body: d };
  const [resp] = await mandar(ctx.webhook, updateDe('/comissao', GABRIEL));
  const antes = resp.text.split('\n\n📈')[0];
  assert.ok(resp.text.includes('📈 *Ritmo do mês*'), resp.text);
  assert.ok(antes.includes('Sua comissão: *R$ 60,00*') && antes.includes('Faltam 352 pods do time'), resp.text);
});

teste('ritmo: resumo das 3h usa o dia que fechou; o fechamento não muda', async (ctx) => {
  respostas.bot_comissao = { status: 200, body: { ok: true, mes: '01/11 → 30/11', unidades_mes: 48, unidades_hoje: 8, taxa_atual: 2, comissao: 96, faltam_para_proxima: 352, proxima_taxa: 2.5, fecha_hoje: false } };
  const texto = await ctx.mod.textoComissaoRelatorio('2026-11-04');
  assert.ok(texto.includes('*Ritmo do mês* (dia 4 de 30)'), texto);
  respostas.bot_comissao = { status: 200, body: { ok: true, mes: '01/11 → 30/11', unidades_mes: 400, taxa_atual: 3, comissao: 1200, faltam_para_proxima: null, fecha_hoje: true } };
  const fechamento = await ctx.mod.textoComissaoRelatorio('2026-11-30');
  assert.ok(fechamento.includes('FECHAMENTO') && !fechamento.includes('Ritmo'), fechamento);
});

const ENTRADA_OK = (sabor, q, total) => ({ status: 'ok', direction: 'entrada', model: 'Ignite 15500 (V155)', flavor: sabor, qty: q, stock_after: total, flavor_id: 'f-' + sabor, input: 'v155 ' + sabor });

teste('resposta: queda de conexão passageira → tenta de novo e a resposta sai', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [ENTRADA_OK('Menthol', 3, 3), ENTRADA_OK('Grape Ice', 1, 1)] } };
  derrubarTelegram = 2;
  const [resp] = await mandar(ctx.webhook, updateDe('+3 v155 menthol\n+1 v155 grape ice', GABRIEL, { chat: GRUPO_REPOSICAO }));
  assert.ok(resp.text.includes('✅ *Entradas registradas:*') && resp.text.includes('Grape Ice: +1'), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1);
});

teste('resposta: Telegram fora → aviso simples, sem token, detalhe só no bot_erros, sem lançar de novo', async (ctx) => {
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [ENTRADA_OK('Menthol', 3, 3)] } };
  derrubarTelegram = 3; // as 3 tentativas da resposta caem; o aviso simples passa
  const [resp] = await mandar(ctx.webhook, updateDe('+3 v155 menthol\n+1 v155 grape ice', GABRIEL, { chat: GRUPO_REPOSICAO }));
  assert.strictEqual(resp.text, '⚠️ Entrada registrada, mas não consegui responder aqui. Confira no sistema.');
  await new Promise(r => setTimeout(r, 50));
  const reg = chamadas.filter(c => c.fn === 'bot_erro_registrar');
  assert.strictEqual(reg.length, 1, JSON.stringify(reg));
  assert.ok(reg[0].body.p_erro.includes('sem conexão') && !reg[0].body.p_erro.includes('token-de-teste') && !reg[0].body.p_erro.includes('/bot'), reg[0].body.p_erro);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1);
  assert.ok(enviadas.every(m => !String(m.text).includes('token-de-teste') && !String(m.text).includes('api.telegram')), JSON.stringify(enviadas));
});

teste('erro de outro comando também não mostra o token no chat', async (ctx) => {
  respostas.bot_ler_estoque = { status: 500, body: { message: 'falhou em https://api.telegram.org/bot123456:ABCdef_ghi/sendMessage e token-de-teste' } };
  const msgs = await mandarTudo(ctx.webhook, update('/zerados'));
  const t = msgs.map(m => m.text).join('\n');
  assert.ok(!t.includes('ABCdef_ghi') && !t.includes('token-de-teste'), t);
});

teste('semToken e splitMessage: tira o token; corta resposta grande em partes < 4096', async (ctx) => {
  assert.strictEqual(ctx.mod.semToken('request to https://api.telegram.org/bot123:AbC-d_9/sendMessage failed, reason: '), 'request to https://api.telegram.org/bot<token>/sendMessage failed, reason: ');
  const grande = Array.from({ length: 300 }, (_, i) => `📦 Elfbar 40000 Create – Sabor número ${i}: +2 (total: 2)`).join('\n') + '\n' + 'x'.repeat(9000);
  const partes = ctx.mod.splitMessage(grande);
  assert.ok(partes.length >= 5 && partes.every(p => p.length <= 3800), partes.map(p => p.length).join(','));
  assert.strictEqual(partes.join('\n').replace(/\n/g, ''), grande.replace(/\n/g, ''));
});


// ---------------------------------------------------------------------------
// ESTOQUE DIVIDIDO (Rodrigo / Gabriel)
// ---------------------------------------------------------------------------
const GRUPO_GABRIEL = -301;
const GRUPO_RODRIGO = -302;
function estadoDividido(dividido = true, grupos = true) {
  respostas.bot_estoque_estado = { status: 200, body: {
    dividido, ativo: { nome: 'Rodrigo' }, grupo_antigo: String(GRUPO_VENDAS),
    estoques: [
      { nome: 'Gabriel', chat_id: grupos ? String(GRUPO_GABRIEL) : null },
      { nome: 'Rodrigo', chat_id: grupos ? String(GRUPO_RODRIGO) : null },
    ] } };
}
const baixaEstoqueOk = (extra = {}) => ({ status: 200, body: {
  resultados: [{ status: 'ok', direction: 'baixa', qty: 1, model: 'Ignite V80', flavor: 'Grape Ice', stock_after: 2, sale_id: 's1', flavor_id: 'f1' }],
  resumo: { ok: 1, erros: 0, total: 1 }, vendedor: 'Gabriel', ...extra } });

teste('estoque: chave desligada — baixa no grupo antigo segue igual e leva os cabeçalhos de origem', async (ctx) => {
  estadoDividido(false);
  respostas.bot_movimentar_estoque = baixaEstoqueOk({ vendedor: 'Rodrigo' });
  const [resp] = await mandar(ctx.webhook, update('-1 Ignite V80 Grape Ice', { from: FUNCIONARIO, nome: 'Rodrigo' }));
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].headers['x-bot-chat'], String(GRUPO_VENDAS));
  assert.strictEqual(rpc[0].headers['x-bot-user'], String(FUNCIONARIO));
  assert.strictEqual(rpc[0].body.p_meta.estoque, undefined);
  assert.ok(/Venda de: Rodrigo/.test(resp.text), resp.text);
  assert.ok(!/Estoque:/.test(resp.text), 'sem a linha de estoque com a chave desligada');
});

teste('estoque: grupo "Comprovantes Gabriel" é ligado pelo nome e, antes da virada, só espera', async (ctx) => {
  estadoDividido(false, false);
  respostas.bot_estoque_grupo = (b) => {
    estadoDividido(false, true);
    return { status: 200, body: { ok: true, ja: false, nome: 'Gabriel' } };
  };
  const upd = update('oi', { chat: GRUPO_GABRIEL });
  upd.message.chat.title = 'Comprovantes Gabriel';
  const [boasVindas] = await mandar(ctx.webhook, upd);
  const liga = chamadas.filter(c => c.fn === 'bot_estoque_grupo');
  assert.strictEqual(liga.length, 1);
  assert.strictEqual(liga[0].body.p_chat_id, String(GRUPO_GABRIEL));
  assert.strictEqual(liga[0].body.p_titulo, 'Comprovantes Gabriel');
  assert.ok(/estoque do Gabriel/.test(boasVindas.text) && /virada/.test(boasVindas.text), boasVindas.text);

  const upd2 = update('-1 Ignite V80 Grape Ice', { chat: GRUPO_GABRIEL });
  upd2.message.chat.title = 'Comprovantes Gabriel';
  const [aviso] = await mandar(ctx.webhook, upd2);
  assert.ok(/começa a valer na virada/.test(aviso.text), aviso.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0, 'nada é lançado antes da virada');
});

teste('estoque: grupo antigo com outro papel nunca vira grupo de estoque', async (ctx) => {
  estadoDividido(false, false);
  respostas.bot_movimentar_estoque = baixaEstoqueOk();
  const upd = update('-1 Ignite V80 Grape Ice');
  upd.message.chat.title = 'COMPROVANTES Rodrigo';
  await mandar(ctx.webhook, upd);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_estoque_grupo').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 1);
});

teste('estoque dividido: baixa no grupo do Gabriel sai do estoque dele, seja quem for que mandou', async (ctx) => {
  estadoDividido(true);
  respostas.bot_movimentar_estoque = baixaEstoqueOk({ estoque: 'Gabriel' });
  const [resp] = await mandar(ctx.webhook, update('-1 Ignite V80 Grape Ice', { chat: GRUPO_GABRIEL, from: DONO }));
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(String(rpc[0].body.p_meta.chat_id), String(GRUPO_GABRIEL));
  assert.strictEqual(rpc[0].headers['x-bot-chat'], String(GRUPO_GABRIEL));
  assert.ok(/Estoque: Gabriel/.test(resp.text) && /Venda de: Gabriel/.test(resp.text), resp.text);
});

teste('estoque dividido: entrada no grupo do vendedor continua recusada (é no de reposição)', async (ctx) => {
  estadoDividido(true);
  const [resp] = await mandar(ctx.webhook, update('+5 Ignite V80 Grape Ice', { chat: GRUPO_GABRIEL }));
  assert.ok(/Reposição é no grupo de reposição/.test(resp.text), resp.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
});

teste('estoque dividido: grupo antigo fica só para consulta (baixa e comprovante avisam)', async (ctx) => {
  estadoDividido(true);
  const [resp] = await mandar(ctx.webhook, update('-1 Ignite V80 Grape Ice'));
  assert.ok(/só para consulta/.test(resp.text), resp.text);
  const [resp2] = await mandar(ctx.webhook, updateArquivo({}));
  assert.ok(/só para consulta/.test(resp2.text), resp2.text);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 0);
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_comprovante_registrar').length, 0);
  // consulta continua
  respostas.bot_ler_estoque = { status: 200, body: [{ modelo: 'Ignite V80', marca: 'Ignite', total: 3, sabores: [{ sabor: 'Grape Ice', qty: 3 }] }] };
  const [resp3] = await mandar(ctx.webhook, update('/estoque total'));
  assert.ok(/Estoque atual/.test(resp3.text), resp3.text);
});

teste('estoque dividido: baixa de fora dos grupos pergunta de qual estoque e entende a resposta', async (ctx) => {
  estadoDividido(true);
  respostas.bot_movimentar_estoque = (b) => (b.p_meta && b.p_meta.estoque)
    ? baixaEstoqueOk({ estoque: 'Gabriel' })
    : { status: 200, body: { resultados: [], precisa_estoque: true, estoques: ['Gabriel', 'Rodrigo'] } };
  const [perg] = await mandar(ctx.webhook, update('-1 Ignite V80 Grape Ice', { chat: DONO, tipo: 'private' }));
  assert.ok(/De qual estoque/.test(perg.text) && /Gabriel ou Rodrigo/.test(perg.text), perg.text);
  const [resp] = await mandar(ctx.webhook, update('é do gabriel', { chat: DONO, tipo: 'private' }));
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 2);
  assert.strictEqual(rpc[1].body.p_meta.estoque, 'é do gabriel');
  assert.strictEqual(rpc[1].headers['x-bot-estoque'], 'e do gabriel');
  assert.deepStrictEqual(rpc[1].body.p_items, rpc[0].body.p_items);
  assert.ok(/Estoque: Gabriel/.test(resp.text), resp.text);
  // a pergunta foi consumida: outra mensagem curta não relança nada
  await mandar(ctx.webhook, update('valeu', { chat: DONO, tipo: 'private' }), { esperaResposta: false });
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 2);
});

teste('estoque dividido: resposta que não dá para entender pergunta de novo e depois desiste sem lançar', async (ctx) => {
  estadoDividido(true);
  respostas.bot_movimentar_estoque = { status: 200, body: { resultados: [], precisa_estoque: true } };
  await mandar(ctx.webhook, update('-1 Ignite V80 Grape Ice', { chat: DONO, tipo: 'private' }));
  const [r2] = await mandar(ctx.webhook, update('sei lá', { chat: DONO, tipo: 'private' }));
  assert.ok(/Não entendi de qual estoque/.test(r2.text), r2.text);
  const [r3] = await mandar(ctx.webhook, update('hmm', { chat: DONO, tipo: 'private' }));
  assert.ok(/Nada foi lançado/.test(r3.text), r3.text);
  await mandar(ctx.webhook, update('gabriel', { chat: DONO, tipo: 'private' }), { esperaResposta: false });
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_movimentar_estoque').length, 3);
});

teste('estoque: entrada com o nome em cima da lista diz ao banco onde entra', async (ctx) => {
  estadoDividido(true);
  respostas.bot_movimentar_estoque = { status: 200, body: {
    resultados: [
      { status: 'ok', direction: 'entrada', qty: 5, model: 'Ignite V80', flavor: 'Grape Ice', stock_after: 7, flavor_id: 'f1' },
      { status: 'ok', direction: 'entrada', qty: 2, model: 'Elfbar 40000', flavor: 'Ice King', stock_after: 2, flavor_id: 'f2' },
    ], resumo: { ok: 2, erros: 0, total: 2 }, vendedor: 'Rodrigo', estoque: 'Gabriel' } };
  const [resp] = await mandar(ctx.webhook, update('Gabriel\n+5 Ignite V80 Grape Ice\nElfbar 40000 ice king 2', { chat: GRUPO_REPOSICAO, from: FUNCIONARIO }));
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_meta.estoque, 'Gabriel');
  assert.strictEqual(rpc[0].headers['x-bot-estoque'], 'Gabriel');
  assert.ok(rpc[0].body.p_items.every(i => !/gabriel/i.test(i.produto)), JSON.stringify(rpc[0].body.p_items));
  assert.ok(/Estoque: Gabriel/.test(resp.text), resp.text);
});

teste('estoque: entrada só com itens sem prefixo e nome em cima (formato da reposição)', async (ctx) => {
  estadoDividido(true);
  respostas.bot_movimentar_estoque = { status: 200, body: {
    resultados: [{ status: 'ok', direction: 'entrada', qty: 2, model: 'Elfbar 40000', flavor: 'Ice King', stock_after: 2, flavor_id: 'f2' }],
    resumo: { ok: 1, erros: 0, total: 1 }, estoque: 'Rodrigo' } };
  await mandar(ctx.webhook, update('Estoque do Rodrigo:\nElfbar 40000 ice king 2', { chat: GRUPO_REPOSICAO, from: FUNCIONARIO }));
  const rpc = chamadas.filter(c => c.fn === 'bot_movimentar_estoque');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_meta.estoque, 'Rodrigo');
  assert.deepStrictEqual(rpc[0].body.p_items, [{ produto: 'Elfbar 40000 ice king', qty: 2 }]);
});

teste('/ativar avisa o estoque ativo nos grupos e lista os pedidos em aberto do anterior', async (ctx) => {
  estadoDividido(true);
  respostas.bot_estoque_ativar = { status: 200, body: { ok: true, ja_ativo: false, ativo: 'Gabriel', anterior: 'Rodrigo', dividido: true,
    grupos: [String(GRUPO_GABRIEL), String(GRUPO_RODRIGO)],
    pendentes: [
      { loja: '015 Pods', ref: 'abc', cliente: 'João', total: 120, hora: '05/12 16:40', pago: true },
      { loja: 'Sharks Pods', ref: '1700', cliente: 'Maria', total: 89.9, hora: '05/12 16:55', pago: false },
    ] } };
  const msgs = await mandar(ctx.webhook, update('/ativar', { chat: GRUPO_GABRIEL, from: FUNCIONARIO, nome: 'Gabriel' }));
  await new Promise(r => setTimeout(r, 80));
  const rpc = chamadas.filter(c => c.fn === 'bot_estoque_ativar');
  assert.strictEqual(rpc.length, 1);
  assert.strictEqual(rpc[0].body.p_nome, null);
  assert.strictEqual(rpc[0].body.p_meta.user_id, String(FUNCIONARIO));
  const avisos = enviadas.filter(m => /Estoque ativo agora: \*Gabriel\*/.test(m.text));
  assert.deepStrictEqual(avisos.map(m => String(m.chat_id)).sort(), [String(GRUPO_GABRIEL), String(GRUPO_RODRIGO)].sort());
  assert.ok(/Tem 2 pedidos em aberto do estoque do Rodrigo/.test(msgs[0].text), msgs[0].text);
  assert.ok(/João/.test(msgs[0].text) && /já pago/.test(msgs[0].text));
});

teste('/ativar Gabriel (sócio) manda o nome; erro do banco aparece simples', async (ctx) => {
  estadoDividido(false);
  respostas.bot_estoque_ativar = { status: 200, body: { ok: false, erro: 'Você só pode ativar o seu estoque. Mande /ativar sem nome.' } };
  const [resp] = await mandar(ctx.webhook, update('/ativar Gabriel', { from: FUNCIONARIO }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_estoque_ativar')[0].body.p_nome, 'Gabriel');
  assert.ok(/só pode ativar o seu estoque/.test(resp.text), resp.text);
});

teste('/ativar com a chave desligada avisa que a divisão ainda não está valendo', async (ctx) => {
  estadoDividido(false);
  respostas.bot_estoque_ativar = { status: 200, body: { ok: true, ativo: 'Rodrigo', anterior: null, dividido: false, grupos: [], pendentes: [] } };
  const [resp] = await mandar(ctx.webhook, update('/ativar', { from: FUNCIONARIO }));
  assert.ok(/Estoque ativo agora: \*Rodrigo\*/.test(resp.text) && /ainda não está ligada/.test(resp.text), resp.text);
});

teste('/meia marca a última baixa e /meia desfazer tira', async (ctx) => {
  estadoDividido(false);
  respostas.bot_meia = (b) => ({ status: 200, body: b.p_desfazer
    ? { ok: true, desfeito: true, estava_marcada: true, itens: '1x Ignite V80 Grape Ice', dono: 'Rodrigo', outro: 'Gabriel', quando: '05/12 10:00' }
    : { ok: true, desfeito: false, ja_marcada: false, itens: '1x Ignite V80 Grape Ice', dono: 'Rodrigo', outro: 'Gabriel', quando: '05/12 10:00', unidades: 1 } });
  const [resp] = await mandar(ctx.webhook, update('/meia', { from: FUNCIONARIO }));
  assert.ok(/Meia comissão/.test(resp.text) && /Metade para Rodrigo, metade para Gabriel/.test(resp.text), resp.text);
  const [resp2] = await mandar(ctx.webhook, update('/meia desfazer', { from: FUNCIONARIO }));
  const rpc = chamadas.filter(c => c.fn === 'bot_meia');
  assert.strictEqual(rpc[0].body.p_desfazer, false);
  assert.strictEqual(rpc[1].body.p_desfazer, true);
  assert.strictEqual(String(rpc[0].body.p_meta.chat_id), String(GRUPO_VENDAS));
  assert.ok(/desfeita/.test(resp2.text), resp2.text);
});

teste('estoque dividido: /estoque no grupo do Gabriel mostra o estoque dele; com nome, o do outro', async (ctx) => {
  estadoDividido(true);
  const corpo = [{ modelo: 'Ignite V80', marca: 'Ignite', total: 3, sabores: [{ sabor: 'Grape Ice', qty: 3 }] }];
  respostas.bot_ler_estoque_de = { status: 200, body: corpo };
  respostas.bot_ler_estoque = { status: 200, body: corpo };
  const [resp] = await mandar(ctx.webhook, update('/estoque', { chat: GRUPO_GABRIEL }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ler_estoque_de')[0].body.p_estoque, 'Gabriel');
  assert.ok(/Estoque atual — Gabriel/.test(resp.text), resp.text);
  await mandar(ctx.webhook, update('/estoque detalhado rodrigo', { chat: GRUPO_GABRIEL }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ler_estoque_de')[1].body.p_estoque, 'Rodrigo');
  await mandar(ctx.webhook, update('/estoque total', { chat: GRUPO_GABRIEL }));
  assert.strictEqual(chamadas.filter(c => c.fn === 'bot_ler_estoque').length, 1);
});

teste('estoque: uso de comando é contado e nunca derruba a resposta', async (ctx) => {
  estadoDividido(false);
  respostas.bot_uso_registrar = { status: 500, body: { message: 'fora do ar' } };
  respostas.bot_ler_estoque = { status: 200, body: [] };
  const [resp] = await mandar(ctx.webhook, update('/estoque'));
  await new Promise(r => setTimeout(r, 50));
  const uso = chamadas.filter(c => c.fn === 'bot_uso_registrar');
  assert.strictEqual(uso.length, 1);
  assert.strictEqual(uso[0].body.p_chave, '/estoque');
  assert.ok(/Estoque vazio/.test(resp.text), resp.text);
});

teste('estoque: entender o nome do jeito que a pessoa escrever', async (ctx) => {
  const est = { estoques: [{ nome: 'Gabriel' }, { nome: 'Rodrigo' }] };
  const f = ctx.mod.estoqueDoTexto;
  assert.strictEqual(f('Rodrigo', est), 'Rodrigo');
  assert.strictEqual(f('do rod', est), 'Rodrigo');
  assert.strictEqual(f('é do gabriel', est), 'Gabriel');
  assert.strictEqual(f('gabi', est), 'Gabriel');
  assert.strictEqual(f('G', est), 'Gabriel');
  assert.strictEqual(f('rodrigo e gabriel', est), null);
  assert.strictEqual(f('sim', est), null);
  assert.strictEqual(ctx.mod.ehLinhaDeEstoque('Gabriel:', est), true);
  assert.strictEqual(ctx.mod.ehLinhaDeEstoque('Elfbar 40000 grape 5', est), false);
  assert.strictEqual(ctx.mod.ehLinhaDeEstoque('+5 Gabriel', est), false);
});

async function main() {
  const falsos = await subirFalsos();

  // Env vars ANTES do require: o index.js lê tudo no topo do módulo.
  process.env.TELEGRAM_TOKEN = 'token-de-teste';
  process.env.TELEGRAM_API_BASE = falsos.telegram;
  process.env.SUPABASE_URL = falsos.supabase;
  process.env.GEMINI_API_BASE = falsos.gemini;
  process.env.GEMINI_API_KEY = 'chave-de-teste';
  process.env.ANTHROPIC_API_KEY = 'chave-claude-de-teste';
  process.env.ANTHROPIC_BASE_URL = falsos.claude;
  process.env.SUPABASE_ANON_KEY = 'anon-de-teste';
  process.env.BOT_SYNC_TOKEN = 'token-de-teste';
  process.env.ADMIN_USER_ID = String(DONO);
  process.env.LUCAS_USER_ID = String(DONO);
  process.env.VENDAS_CHAT_ID = String(GRUPO_VENDAS);
  process.env.REPOSICAO_CHAT_ID = String(GRUPO_REPOSICAO);

  const mod = require('./index.js');
  mod._esperasTelegramTeste([5, 5]);
  const { app } = mod;
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  // `mod` fica no ctx pros testes que chamam função exportada direto (fechamento),
  // em vez de dirigir o webhook.
  const ctx = { webhook: `http://127.0.0.1:${server.address().port}/webhook`, mod };

  let falhas = 0;
  for (const t of testes) {
    enviadas.length = 0;
    chamadas.length = 0;
    chamadasGemini.length = 0;
    chamadasTelegram.length = 0;
    chamadasClaude.length = 0;
    respostaClaude = null;
    respostas = {};
    respostasTelegram = {};
    derrubarTelegram = 0;
    respostaGemini = null;
    mod._resetEstadoTeste(); // config, fornecedor pendente e marcação de atacado
    try {
      await t.fn(ctx);
      // A fixada das tarefas roda DEPOIS da resposta: espera ela terminar
      // aqui, pra não vazar mensagem pro próximo teste.
      await new Promise(r => setTimeout(r, 30));
      await mod._esperarFixadaTeste();
      console.log(`✅ ${t.nome}`);
    } catch (err) {
      falhas++;
      console.log(`❌ ${t.nome}\n   ${err.message}`);
    }
  }

  server.close();
  falsos.fechar();
  console.log(`\n${testes.length - falhas}/${testes.length} testes passaram`);
  process.exit(falhas ? 1 : 0); // os crons do index.js seguram o processo
}

main();
