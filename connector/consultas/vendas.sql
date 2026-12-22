-- Vendas do caixa (UniPlus da Shopping Rural, PostgreSQL). Só leitura. Duas perguntas com as mesmas contas:
--   $2 nulo: as vendas com CPF a partir de $1;   $2 = lista de chaves de nota (44 números): essas vendas, mesmo sem CPF.
-- operacao = a venda; item = os produtos dela; entidade = clientes; devolucao/devolucaoitem = devoluções.
--
-- Roda a cada minuto no banco da loja, por isso olha só as últimas 30 mil operações (uns 3 meses), pela
-- chave. Não há índice por data: sem esse corte, ela passava por todas as vendas (394 mil, quase 3 s).
-- "at" é quando a venda terminou ou foi cancelada: o cancelamento aparece como novidade e tira os pontos.
-- Devolução (sem as abertas, 0, e as canceladas, 3): o que voltou sai do item e do total, pela quantidade.
-- "discount" é o desconto dado pelo caixa; promoção automática não entra, para não passar por vale usado.
-- Ficam de fora: operação que não é venda (tipo diferente de 1) e, sem a chave da nota, venda sem CPF ou com CNPJ.
WITH corte AS (
  SELECT max(id) - 30000 AS id FROM public.operacao
), devolvido AS (
  SELECT di.idoperacaoitem AS iditem, sum(di.quantidade) AS quantidade
    FROM public.devolucao d
    JOIN public.devolucaoitem di ON di.iddevolucao = d.id
   WHERE d.origem = 35 AND d.status NOT IN (0, 3) AND d.idorigem > (SELECT id FROM corte)
   GROUP BY di.idoperacaoitem
)
SELECT o.id,
       o.chaveacessonfce AS key,
       greatest(o.horafinal, o.canceladodata) AT TIME ZONE 'America/Sao_Paulo' AS at,
       c.doc AS cpf,
       CASE WHEN o.cancelado = 1 OR o.statusnfce = 4 THEN 'cancelada' ELSE 'finalizada' END AS status,
       o.valorliquido - coalesce(p.devolvido, 0) AS total,
       coalesce(o.descontoitem, 0) + coalesce(o.descontosubtotal, 0) AS discount,
       coalesce(p.items, '[]'::jsonb) AS items
  FROM public.operacao o
 CROSS JOIN LATERAL (
       -- O CPF digitado no caixa; sem ele, o do cliente cadastrado escolhido na venda.
       SELECT coalesce(
         nullif(regexp_replace(o.consumidorcpfcnpj, '[^0-9]', '', 'g'), ''),
         (SELECT nullif(regexp_replace(e.cnpjcpf, '[^0-9]', '', 'g'), '')
            FROM public.entidade e WHERE e.codigo = o.cliente LIMIT 1)
       ) AS doc) c
 CROSS JOIN LATERAL (
       SELECT sum(i.precoliquido - i.liquido) AS devolvido,
              jsonb_agg(jsonb_build_object('sku', i.produto, 'qty', i.quantidade - i.volta, 'total', i.liquido)
                        ORDER BY i.contador, i.id) AS items
         FROM (SELECT x.*, round(x.precoliquido * (1 - x.volta / nullif(x.quantidade, 0)), 2) AS liquido
                 FROM (SELECT it.id, it.contador, it.produto, it.quantidade, it.precoliquido,
                              least(it.quantidade, coalesce(v.quantidade, 0)) AS volta
                         FROM public.item it
                         LEFT JOIN devolvido v ON v.iditem = it.id
                        WHERE it.idoperacao = o.id AND it.cancelado = 0) x) i) p
 WHERE o.id > (SELECT id FROM corte)
   AND o.tipo = 1
   AND CASE WHEN $2::text[] IS NOT NULL THEN o.chaveacessonfce = ANY ($2::text[])
            ELSE length(c.doc) = 11 AND (o.horafinal >= ($1::timestamptz AT TIME ZONE 'America/Sao_Paulo')
                                      OR o.canceladodata >= ($1::timestamptz AT TIME ZONE 'America/Sao_Paulo')) END
   AND (o.cancelado = 1
     OR o.statusnfce IN (1, 4)
     OR (o.statusnfce IS NULL AND o.cancelado = 0 AND o.statusprocessamento = 2 AND o.horafinal IS NOT NULL))
 ORDER BY at, o.id
 LIMIT 200
