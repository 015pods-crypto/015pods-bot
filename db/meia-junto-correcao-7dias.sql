-- 10/12/2026 — /meia junto com a venda e /correção com 7 dias.
-- Só funções NOVAS: as antigas (bot_meia, bot_correcao_lista,
-- bot_correcao_desfazer) ficam como estão, e a versão anterior do bot continua
-- funcionando com elas (ponto de volta sem mexer no banco).

-- ---------------------------------------------------------------------------
-- /meia de UMA venda escolhida:
--   p_sale_ids  -> as vendas que acabaram de entrar (o /meia veio junto), ou
--   p_msg_ts    -> a hora da mensagem respondida (o /meia veio em resposta);
--                  p_do_bot = a mensagem respondida é a confirmação do bot;
--                  p_unidades = quantas unidades a mensagem dizia (confere).
-- A venda tem que ser deste grupo, do bot, não cancelada, não troca, e do mês
-- de comissão que ainda está aberto.
-- ---------------------------------------------------------------------------
create or replace function public.bot_meia_venda(
  p_token text, p_meta jsonb, p_sale_ids uuid[] default null,
  p_msg_ts timestamptz default null, p_do_bot boolean default false,
  p_unidades integer default null, p_desfazer boolean default false)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $function$
declare v_meta jsonb := coalesce(p_meta, '{}'::jsonb); v_chat text := nullif(v_meta ->> 'chat_id', '');
        v_tg text := public.tg_do_meta(coalesce(p_meta, '{}'::jsonb));
        v_s record; v_outro uuid; v_outro_nome text; v_dono_nome text; v_ids uuid[]; v_un int; v_itens text; v_ja int; v_n int;
        v_nv int; v_quando timestamptz;
begin
  if not public.bot_token_ok(p_token) then raise exception 'token inválido' using errcode = '42501'; end if;
  if v_chat is null then return jsonb_build_object('ok', false, 'erro', 'Não sei de qual grupo é essa venda.'); end if;

  if p_sale_ids is not null and array_length(p_sale_ids, 1) > 0 then
    select array_agg(s.id order by s.id), count(distinct s.vendedor_id), min(s.sold_at),
           count(*) filter (where s.vendedor_id is null)
      into v_ids, v_nv, v_quando, v_n
      from sales s
     where s.id = any(p_sale_ids) and s.chat_origem = v_chat
       and s.notes ilike 'bot telegram%' and s.notes not ilike '%troca%' and s.status <> 'cancelada';
    if v_ids is null or array_length(v_ids, 1) <> (select count(distinct x) from unnest(p_sale_ids) x) then
      return jsonb_build_object('ok', false, 'erro', 'Não achei a venda para dividir.');
    end if;
    if v_n > 0 then return jsonb_build_object('ok', false, 'erro', 'Essa venda está sem vendedor. Defina o vendedor no sistema antes.'); end if;
    if v_nv <> 1 then return jsonb_build_object('ok', false, 'erro', 'Não achei a venda para dividir.'); end if;
    select s.id, s.sold_at, s.vendedor_id, s.chat_origem into v_s from sales s where s.id = v_ids[1];
  elsif p_msg_ts is not null then
    -- a venda daquela mensagem: o lote (mesma hora de gravação) mais perto da
    -- hora da mensagem e, quando a mensagem diz, com as mesmas unidades.
    select l.sold_at, l.vendedor_id, l.chat_origem, l.ids into v_s
      from (select s.sold_at, s.vendedor_id, s.chat_origem, array_agg(s.id order by s.id) ids,
                   (select coalesce(sum(si.qty), 0) from sale_items si
                     where si.sale_id = any(array_agg(s.id))) un
              from sales s
             where s.chat_origem = v_chat
               and s.notes ilike 'bot telegram%' and s.notes not ilike '%troca%' and s.status <> 'cancelada'
               and case when p_do_bot
                        then s.sold_at between p_msg_ts - interval '10 minutes' and p_msg_ts + interval '2 seconds'
                        else s.sold_at between p_msg_ts - interval '1 second' and p_msg_ts + interval '10 minutes' end
             group by s.sold_at, s.vendedor_id, s.chat_origem) l
     where p_unidades is null or l.un = p_unidades
     order by abs(extract(epoch from (l.sold_at - p_msg_ts))) limit 1;
    if v_s.sold_at is null then
      return jsonb_build_object('ok', false, 'erro', 'Não achei a venda dessa mensagem. Se ela foi desfeita ou não entrou, não há o que dividir.');
    end if;
    if v_s.vendedor_id is null then return jsonb_build_object('ok', false, 'erro', 'Essa venda está sem vendedor. Defina o vendedor no sistema antes.'); end if;
    v_ids := v_s.ids;
  else
    return jsonb_build_object('ok', false, 'erro', 'Não achei a venda para dividir.');
  end if;

  -- comissão já fechada não muda
  if (select c.inicio from public.bot_ciclo(v_s.sold_at) c) is distinct from (select c.inicio from public.bot_ciclo(now()) c) then
    return jsonb_build_object('ok', false, 'erro', 'Essa venda é de um mês de comissão já fechado. Não dá para dividir pelo bot.');
  end if;

  select count(*), (array_agg(v.id))[1], (array_agg(v.nome))[1] into v_n, v_outro, v_outro_nome
    from vendedores v where v.ativo and v.id <> v_s.vendedor_id;
  if v_n <> 1 then return jsonb_build_object('ok', false, 'erro', 'Não sei com quem dividir (preciso de exatamente dois vendedores ativos).'); end if;
  select nome into v_dono_nome from vendedores where id = v_s.vendedor_id;

  select coalesce(sum(si.qty), 0), string_agg(si.qty || 'x ' || m.name || ' ' || f.name, ', ')
    into v_un, v_itens
    from sale_items si join flavors f on f.id = si.flavor_id join models m on m.id = f.model_id
   where si.sale_id = any(v_ids);
  select count(*) into v_ja from venda_meia where sale_id = any(v_ids);
  if p_desfazer then
    delete from venda_meia where sale_id = any(v_ids);
  else
    insert into venda_meia (sale_id, outro_vendedor_id, por)
    select x, v_outro, left(coalesce(v_meta ->> 'nome', v_meta ->> 'username', v_tg), 80) from unnest(v_ids) x
    on conflict (sale_id) do nothing;
  end if;
  return jsonb_build_object('ok', true, 'desfeito', p_desfazer, 'ja_marcada', (v_ja = coalesce(array_length(v_ids, 1), 0)),
    'estava_marcada', v_ja > 0, 'unidades', v_un, 'itens', coalesce(v_itens, ''),
    'dono', v_dono_nome, 'outro', v_outro_nome, 'sale_ids', to_jsonb(v_ids),
    'quando', to_char(v_s.sold_at at time zone 'America/Sao_Paulo', 'DD/MM HH24:MI'));
end $function$;

-- ---------------------------------------------------------------------------
-- /correção: vendas dos últimos p_dias dias (contando hoje, dia do calendário
-- em Brasília), sem limite de quantidade. Só leitura.
-- Quem vê o quê continua igual: vendedor vê as dele, sócio vê as de todos.
-- ---------------------------------------------------------------------------
create or replace function public.bot_correcao_lista_dias(p_token text, p_meta jsonb, p_dias integer default 7)
returns jsonb
language plpgsql stable security definer set search_path to 'public'
as $function$
declare v_socio boolean; v_vend uuid; v_lista jsonb; v_dias int := least(greatest(coalesce(p_dias, 7), 1), 31);
        v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;
        v_ciclo date := (select c.inicio from public.bot_ciclo(now()) c);
begin
  if not public.bot_token_ok(p_token) then return jsonb_build_object('ok', false, 'erro', 'token inválido'); end if;
  v_socio := public.bot_eh_socio(p_meta);
  v_vend  := public.vendedor_do_meta(coalesce(p_meta, '{}'::jsonb) - 'vendedor');
  if not v_socio and v_vend is null then
    return jsonb_build_object('ok', false, 'erro', 'Seu Telegram não está ligado a nenhum vendedor. Mande /sou SeuNome primeiro.');
  end if;

  select coalesce(jsonb_agg(x order by ts desc, id desc), '[]'::jsonb) into v_lista
    from (
      select s.sold_at ts, s.id,
             jsonb_build_object(
               'sale_id', s.id,
               'dia', to_char(s.sold_at at time zone 'America/Sao_Paulo', 'YYYY-MM-DD'),
               'hora', to_char(s.sold_at at time zone 'America/Sao_Paulo', 'HH24:MI'),
               'vendedor', v.nome,
               'atacado', s.notes ilike '%atacado%',
               'meia', exists (select 1 from venda_meia vm where vm.sale_id = s.id),
               'fechada', (select c.inicio from public.bot_ciclo(s.sold_at) c) is distinct from v_ciclo,
               'valor', s.total,
               'unidades', (select coalesce(sum(qty), 0) from sale_items where sale_id = s.id),
               'itens', (select string_agg(si.qty || 'x ' || m.name || ' ' || f.name, ', ' order by m.name, f.name)
                           from sale_items si join flavors f on f.id = si.flavor_id join models m on m.id = f.model_id
                          where si.sale_id = s.id)) x
        from sales s left join vendedores v on v.id = s.vendedor_id
       where s.notes ilike 'bot telegram%' and s.status <> 'cancelada'
         and (s.sold_at at time zone 'America/Sao_Paulo')::date > v_hoje - v_dias
         and (v_socio or s.vendedor_id = v_vend)) t;

  return jsonb_build_object('ok', true, 'socio', v_socio, 'dias', v_dias,
    'hoje', to_char(v_hoje, 'YYYY-MM-DD'), 'vendas', v_lista);
end $function$;

-- ---------------------------------------------------------------------------
-- /correção N: desfaz a venda. Igual à bot_correcao_desfazer, trocando só o
-- prazo: venda dos últimos p_dias dias (era só a do dia / 24h do sócio).
-- Venda de mês de comissão já fechado não é desfeita por aqui.
-- ---------------------------------------------------------------------------
create or replace function public.bot_correcao_desfazer_dias(p_token text, p_sale_id uuid, p_meta jsonb, p_dias integer default 7)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $function$
declare v_socio boolean; v_vend uuid; v_sale sales; v_item record; v_itens text; v_un int;
        v_dias int := least(greatest(coalesce(p_dias, 7), 1), 31);
        v_hoje date := (now() at time zone 'America/Sao_Paulo')::date;
begin
  if not public.bot_token_ok(p_token) then return jsonb_build_object('ok', false, 'erro', 'token inválido'); end if;
  v_socio := public.bot_eh_socio(p_meta);
  v_vend  := public.vendedor_do_meta(coalesce(p_meta, '{}'::jsonb) - 'vendedor');

  select * into v_sale from sales where id = p_sale_id for update;
  if not found or v_sale.notes not ilike 'bot telegram%' then
    return jsonb_build_object('ok', false, 'erro', 'Venda não encontrada.');
  end if;
  if v_sale.status = 'cancelada' then
    return jsonb_build_object('ok', false, 'erro', 'Essa venda já foi desfeita.');
  end if;
  if not v_socio and (v_vend is null or v_sale.vendedor_id is distinct from v_vend) then
    return jsonb_build_object('ok', false, 'erro', 'Você só pode desfazer as suas vendas.');
  end if;
  if (v_sale.sold_at at time zone 'America/Sao_Paulo')::date <= v_hoje - v_dias then
    return jsonb_build_object('ok', false, 'erro', format('Venda com mais de %s dias: cancele pelo Caixa no sistema.', v_dias));
  end if;
  if (select c.inicio from public.bot_ciclo(v_sale.sold_at) c) is distinct from (select c.inicio from public.bot_ciclo(now()) c) then
    return jsonb_build_object('ok', false, 'erro', 'Essa venda é de um mês de comissão já fechado. Peça a um sócio para cancelar pelo Caixa no sistema.');
  end if;

  select string_agg(si.qty || 'x ' || m.name || ' ' || f.name, ', ' order by m.name, f.name), coalesce(sum(si.qty), 0)
    into v_itens, v_un
    from sale_items si join flavors f on f.id = si.flavor_id join models m on m.id = f.model_id
   where si.sale_id = p_sale_id;

  for v_item in select flavor_id, qty from sale_items where sale_id = p_sale_id loop
    update flavors set stock_qty = stock_qty + v_item.qty where id = v_item.flavor_id;
    insert into stock_movements (flavor_id, qty_delta, type, sale_id, notes)
    values (v_item.flavor_id, v_item.qty, 'cancelamento_venda', p_sale_id,
            'bot telegram: /correção por ' || coalesce(nullif(trim(p_meta ->> 'nome'), ''), 'vendedor'));
  end loop;

  update sales set status = 'cancelada' where id = p_sale_id;
  return jsonb_build_object('ok', true, 'itens', coalesce(v_itens, ''), 'unidades', v_un,
    'modelos', (select coalesce(jsonb_agg(jsonb_build_object('modelo', m.name, 'qtd', q)), '[]'::jsonb)
                  from (select f.model_id, sum(si.qty)::int q from sale_items si join flavors f on f.id = si.flavor_id
                         where si.sale_id = p_sale_id group by 1) z join models m on m.id = z.model_id),
    'do_dia', public.dia_loja(v_sale.sold_at) = public.dia_loja(now()),
    'dia', to_char(v_sale.sold_at at time zone 'America/Sao_Paulo', 'DD/MM'),
    'hora', to_char(v_sale.sold_at at time zone 'America/Sao_Paulo', 'HH24:MI'));
end $function$;

revoke all on function public.bot_meia_venda(text, jsonb, uuid[], timestamptz, boolean, integer, boolean) from public, authenticated;
revoke all on function public.bot_correcao_lista_dias(text, jsonb, integer) from public, authenticated;
revoke all on function public.bot_correcao_desfazer_dias(text, uuid, jsonb, integer) from public, authenticated;
grant execute on function public.bot_meia_venda(text, jsonb, uuid[], timestamptz, boolean, integer, boolean) to anon, service_role;
grant execute on function public.bot_correcao_lista_dias(text, jsonb, integer) to anon, service_role;
grant execute on function public.bot_correcao_desfazer_dias(text, uuid, jsonb, integer) to anon, service_role;
