-- Pedidos do vendedor com CPF que estão indo para o caixa agora. Só leitura.
-- dav = pedidos (tipodocumento 4). status 1 = fechado pelo vendedor, esperando o caixa; 2 = já passou no caixa;
-- 3 = cancelado (continua na tela, marcado, para o caixa saber o que houve).
-- Roda a cada 3 segundos: usa o índice de status, que tem poucas dezenas de linhas em 1.
-- Só os últimos 45 minutos: pedido esquecido, ou que só será pago outro dia, não é alguém na loja agora.
SELECT 'pedido-' || d.id AS id,
       '' AS pdv,
       d.codigo AS pedido,
       regexp_replace(d.cnpjcpfcliente, '[^0-9]', '', 'g') AS cpf,
       d.valor AS total,
       d.status = 3 AS cancelado
  FROM public.dav d
 WHERE d.status IN (1, 3)
   AND d.tipodocumento = 4
   AND d.datainclusao >= (now() AT TIME ZONE 'America/Sao_Paulo') - interval '45 minutes'
   AND length(regexp_replace(d.cnpjcpfcliente, '[^0-9]', '', 'g')) = 11
 ORDER BY d.datainclusao DESC
 LIMIT 50
