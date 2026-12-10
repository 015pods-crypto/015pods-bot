-- 10/12/2026 — /desatacado guardado no banco (funciona depois de o bot reiniciar).
-- Uma linha por grupo: a última marcação de atacado feita ali.
create table if not exists public.bot_atacado_marcacao (
  chat_id   text primary key,
  sale_ids  text[] not null,
  texto     text not null default '',
  autor     text,
  criado_em timestamptz not null default now()
);
alter table public.bot_atacado_marcacao enable row level security;
revoke all on table public.bot_atacado_marcacao from anon, authenticated;

create or replace function public.bot_atacado_lembrar(p_token text, p_chat text, p_sale_ids text[], p_texto text, p_autor text default null)
returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
begin
  if not public.bot_token_ok(p_token) then return jsonb_build_object('ok', false, 'erro', 'token inválido'); end if;
  if nullif(btrim(coalesce(p_chat, '')), '') is null or p_sale_ids is null or coalesce(array_length(p_sale_ids, 1), 0) = 0 then
    return jsonb_build_object('ok', false, 'erro', 'faltou o grupo ou a venda');
  end if;
  insert into bot_atacado_marcacao (chat_id, sale_ids, texto, autor, criado_em)
  values (btrim(p_chat), p_sale_ids, coalesce(p_texto, ''), nullif(btrim(coalesce(p_autor, '')), ''), now())
  on conflict (chat_id) do update set sale_ids = excluded.sale_ids, texto = excluded.texto, autor = excluded.autor, criado_em = now();
  return jsonb_build_object('ok', true);
end $function$;

create or replace function public.bot_atacado_ultima(p_token text, p_chat text)
returns jsonb language plpgsql stable security definer set search_path to 'public'
as $function$
declare v bot_atacado_marcacao;
begin
  if not public.bot_token_ok(p_token) then return jsonb_build_object('ok', false, 'erro', 'token inválido'); end if;
  select * into v from bot_atacado_marcacao where chat_id = btrim(coalesce(p_chat, ''));
  if not found then return jsonb_build_object('ok', true, 'tem', false); end if;
  return jsonb_build_object('ok', true, 'tem', true, 'sale_ids', to_jsonb(v.sale_ids), 'texto', v.texto, 'autor', v.autor,
    'quando', to_char(v.criado_em at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI'),
    'fechada', exists (select 1 from sales s where s.id::text = any(v.sale_ids)
                        and (select c.inicio from public.bot_ciclo(s.sold_at) c) is distinct from (select c.inicio from public.bot_ciclo(now()) c)));
end $function$;

create or replace function public.bot_atacado_esquecer(p_token text, p_chat text)
returns jsonb language plpgsql security definer set search_path to 'public'
as $function$
begin
  if not public.bot_token_ok(p_token) then return jsonb_build_object('ok', false, 'erro', 'token inválido'); end if;
  delete from bot_atacado_marcacao where chat_id = btrim(coalesce(p_chat, ''));
  return jsonb_build_object('ok', true);
end $function$;

revoke all on function public.bot_atacado_lembrar(text, text, text[], text, text) from public, authenticated;
revoke all on function public.bot_atacado_ultima(text, text) from public, authenticated;
revoke all on function public.bot_atacado_esquecer(text, text) from public, authenticated;
grant execute on function public.bot_atacado_lembrar(text, text, text[], text, text) to anon, service_role;
grant execute on function public.bot_atacado_ultima(text, text) to anon, service_role;
grant execute on function public.bot_atacado_esquecer(text, text) to anon, service_role;
