-- Grupo que virou supergrupo (11/12/2026).
-- O Telegram troca o número do grupo quando ele vira supergrupo (ao mudar
-- nome/permissões/histórico). Em 10/12 22:34 os dois "Comprovantes" mudaram e
-- o bot passou a ignorar as mensagens deles. Esta função troca o número
-- antigo pelo novo em todo lugar que o bot e as telas usam para achar o grupo.
-- Não muda valor, produto, vendedor, data, estoque nem comissão: só o número.
-- Registros de histórico do bot (bot_chats, bot_erros, bot_uso) ficam como estão.

create table if not exists public.bot_grupo_migracoes (
  id bigserial primary key,
  velho text not null,
  novo text not null,
  titulo text,
  em timestamptz not null default now(),
  trocados jsonb not null default '{}'::jsonb,
  -- para voltar: [{tabela, id, coluna, antigo}]
  copia jsonb not null default '[]'::jsonb
);
alter table public.bot_grupo_migracoes enable row level security;
revoke all on public.bot_grupo_migracoes from anon, authenticated;

create or replace function public.bot_grupo_migrou(p_token text, p_velho text, p_novo text, p_titulo text default null)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_copia jsonb := '[]'::jsonb;
  v_trocados jsonb := '{}'::jsonb;
  n int;
  v_estoque text;
  v_chaves text;
begin
  if not public.bot_token_ok(p_token) then raise exception 'token inválido' using errcode = '42501'; end if;
  p_velho := btrim(coalesce(p_velho, '')); p_novo := btrim(coalesce(p_novo, ''));
  if p_velho !~ '^-?\d+$' or p_novo !~ '^-?\d+$' or p_velho = p_novo then
    return jsonb_build_object('ok', false, 'erro', 'números inválidos');
  end if;

  -- cópia do que vai mudar (só id e valor antigo)
  select coalesce(jsonb_agg(x), '[]'::jsonb) into v_copia from (
    select 'estoques' tabela, vendedor_id::text id, 'grupo_chat_id' coluna, to_jsonb(grupo_chat_id) antigo from estoques where grupo_chat_id = p_velho
    union all select 'sales', id::text, 'chat_origem', to_jsonb(chat_origem) from sales where chat_origem = p_velho
    union all select 'comprovantes', id::text, 'chat_id', to_jsonb(chat_id) from comprovantes where chat_id = p_velho
    union all select 'bot_atacado_marcacao', ctid::text, 'chat_id', to_jsonb(chat_id) from bot_atacado_marcacao where chat_id = p_velho
    union all select 'desconto_combinado', ctid::text, 'chat_id', to_jsonb(chat_id) from desconto_combinado where chat_id = p_velho
    union all select 'cobranca_enviada', ctid::text, 'chat', to_jsonb(chat) from cobranca_enviada where chat = p_velho
    union all select 'tarefas_itens', ctid::text, 'chat_id', to_jsonb(chat_id) from tarefas_itens where chat_id = p_velho
    union all select 'tarefas_resumos', ctid::text, 'chat_id', to_jsonb(chat_id) from tarefas_resumos where chat_id = p_velho
    union all select 'bot_mensagens_fila', id::text, 'chat_id', to_jsonb(chat_id) from bot_mensagens_fila where chat_id = p_velho and enviado_em is null
    union all select 'integration_config', key, 'value', to_jsonb(value) from integration_config where btrim(value) = p_velho
    union all select 'despesas_rod', id::text, 'meta', meta from despesas_rod where meta->>'chat_id' = p_velho
    union all select 'trocas', id::text, 'telegram_meta', telegram_meta from trocas where telegram_meta->>'chat_id' = p_velho
    union all select 'bot_sales_pendentes', id::text, 'telegram_meta', telegram_meta from bot_sales_pendentes where telegram_meta->>'chat_id' = p_velho
  ) x;

  update estoques set grupo_chat_id = p_novo where grupo_chat_id = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('estoques', n); end if;
  update sales set chat_origem = p_novo where chat_origem = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('vendas', n); end if;
  update comprovantes set chat_id = p_novo where chat_id = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('comprovantes', n); end if;
  update bot_atacado_marcacao set chat_id = p_novo where chat_id = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('atacado', n); end if;
  update desconto_combinado set chat_id = p_novo where chat_id = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('descontos', n); end if;
  update cobranca_enviada set chat = p_novo where chat = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('cobrancas', n); end if;
  update tarefas_itens set chat_id = p_novo where chat_id = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('tarefas', n); end if;
  update tarefas_resumos set chat_id = p_novo where chat_id = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('tarefas_resumos', n); end if;
  update bot_mensagens_fila set chat_id = p_novo where chat_id = p_velho and enviado_em is null;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('fila', n); end if;
  select string_agg(key, ', ' order by key) into v_chaves from integration_config where btrim(value) = p_velho;
  update integration_config set value = p_novo, updated_at = now() where btrim(value) = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('config', v_chaves); end if;
  update despesas_rod set meta = jsonb_set(meta, '{chat_id}', to_jsonb(p_novo::bigint)) where meta->>'chat_id' = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('dinheiro_entregas', n); end if;
  update trocas set telegram_meta = jsonb_set(telegram_meta, '{chat_id}', to_jsonb(p_novo::bigint)) where telegram_meta->>'chat_id' = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('trocas', n); end if;
  update bot_sales_pendentes set telegram_meta = jsonb_set(telegram_meta, '{chat_id}', to_jsonb(p_novo::bigint)) where telegram_meta->>'chat_id' = p_velho;
  get diagnostics n = row_count; if n > 0 then v_trocados := v_trocados || jsonb_build_object('pendentes', n); end if;

  select nome into v_estoque from estoques where grupo_chat_id = p_novo limit 1;

  -- a mesma troca chega duas vezes (aviso no grupo velho e no novo): grava uma só
  if v_copia <> '[]'::jsonb or not exists (select 1 from bot_grupo_migracoes where velho = p_velho and novo = p_novo) then
    insert into bot_grupo_migracoes (velho, novo, titulo, trocados, copia)
    values (p_velho, p_novo, p_titulo, v_trocados, v_copia);
  end if;

  return jsonb_build_object('ok', true, 'velho', p_velho, 'novo', p_novo, 'estoque', v_estoque,
    'trocados', v_trocados, 'ja', v_copia = '[]'::jsonb);
end $function$;

revoke all on function public.bot_grupo_migrou(text, text, text, text) from public, anon, authenticated;
grant execute on function public.bot_grupo_migrou(text, text, text, text) to anon;

-- Números antigos que já viraram outro (o bot usa para os grupos fixos do Render).
create or replace function public.bot_grupos_migrados(p_token text)
returns jsonb
language plpgsql
stable security definer
set search_path to 'public'
as $function$
begin
  if not public.bot_token_ok(p_token) then raise exception 'token inválido' using errcode = '42501'; end if;
  return coalesce((select jsonb_object_agg(velho, novo) from (
    select distinct on (velho) velho, novo from bot_grupo_migracoes order by velho, id desc) x), '{}'::jsonb);
end $function$;

revoke all on function public.bot_grupos_migrados(text) from public, anon, authenticated;
grant execute on function public.bot_grupos_migrados(text) to anon;
