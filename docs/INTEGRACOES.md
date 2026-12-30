# Integrações — o que está pronto e como ligar

Regra geral: credenciais **só** no servidor (`.env` na máquina da loja ou variáveis da Vercel).
Depois de preencher, reinicie o portal e confira em **Ajustes → Conexões** (situação e, em "Como ligar", as variáveis que faltam).

| Integração | Código | Situação | Como testar |
|---|---|---|---|
| UniPlus | `server/integrations/uniplus.js` | Pronto (lê `/api/erp/products`, incluindo embalagens) | Sincronizar agora em Produtos |
| Site próprio | `server/services/store.js` | Pronto e testado (catálogo, fotos, pedidos) | `docs/SITE.md` |
| Shopee | `SHOPEE_PARTNER_ID`, `SHOPEE_PARTNER_KEY` (`SHOPEE_SANDBOX` para testar) | Pronta no portal; falta a conta de desenvolvedor e ligar a loja | Conexões → Ligar a loja |
| Mercado Livre | `MERCADOLIVRE_CLIENT_ID`, `MERCADOLIVRE_CLIENT_SECRET` | Pronta no portal; app em análise desde 30/12/2026 (até 3 dias úteis). Até ligar, à mão | Conexões → Ligar a loja |
| Google Analytics 4 | `server/integrations/analytics.js` | Pronto, testado com respostas simuladas | Resultados → Buscar dados agora |
| Google Ads | idem | Pronto, testado com respostas simuladas | idem |
| Meta Ads | idem | Pronto, testado com respostas simuladas | idem |
| Meta Lead Ads | idem + `services/leads-inbound.js` | Pronto | Resultados → Trazer contatos do Facebook e Instagram |
| Entrada de leads (webhook) | `services/leads-inbound.js` | Pronto e testado | `POST /api/leads/inbound` |

Os testes em `tests/integrations.test.js` simulam as respostas de cada API. Ao ligar uma conta real,
se o provedor responder diferente, o erro aparece em Ajustes → Conexões com a mensagem original — ajuste
o mapeamento na função correspondente e acrescente o caso ao teste.

---

## UniPlus
- `UNIPLUS_API_URL=http://127.0.0.1:3001` (API local que já existe na máquina da loja).
- Se a API usar outros nomes de campo, ajuste só `mapProduct()` em `uniplus.js`.
- **Custo**: o portal lê `preco_custo`, `custo` ou `custo_medio`. Se o UniPlus enviar, a margem aparece
  para dono e gerente. Se não enviar, o portal funciona igual, só sem margem.
- **Embalagens**: quando a API local enviar `embalagens` (ou `packages`), o portal guarda cada
  opção de venda com unidade, fator, preço e estoque. O estoque de uma embalagem é a quantidade
  inteira que pode ser montada a partir do estoque da unidade base. Essas opções aparecem ao abrir
  o produto, para a equipe conferir antes de preparar o anúncio.
  Ao colocar à venda (pop-up, ficha do anúncio ou cadastro em grade), **Vender como** escolhe a unidade
  ou a embalagem: o anúncio guarda `sellAs` ({ id, unit, description, factor }), o preço sugerido e o custo
  passam a ser os da embalagem e o estoque do site vira `estoque da unidade ÷ fator` (ex.: 7 UN = 2 caixas de 3).

## Site próprio
- Variáveis: `STORE_API_TOKEN`, `STORE_PUBLIC_URL`, `STORE_PRODUCT_PATH`, `STORE_ALLOWED_ORIGINS`, `PORTAL_PUBLIC_URL`.
- Contrato completo (catálogo, fotos, pedidos, fluxo do gateway): `docs/SITE.md`.

## Frete: Melhor Envio (Correios e Jadlog)
- Uma conta no Melhor Envio cota Correios (PAC, SEDEX, Mini Envios) e Jadlog (.Package, .Com) sem contrato
  com cada transportadora. As regras (motoboy por cidade com preço por faixa de valor, pedido mínimo, frete grátis, retirada) ficam em
  **Ajustes › Frete e entrega**; o site pergunta o preço ao portal (`docs/SITE.md`, seção Frete).
- Variáveis: `MELHOR_ENVIO_TOKEN` (gerado no painel do Melhor Envio, em Integrações › Permissões de acesso,
  com a permissão de calcular frete), `MELHOR_ENVIO_CONTACT` (e-mail da loja — a API exige no cabeçalho
  User-Agent) e `MELHOR_ENVIO_SANDBOX=true` para testar no ambiente de teste (o token precisa ser de lá).
- Sem token, o site mostra só motoboy e retirada. Na demonstração, os preços das transportadoras são de exemplo.
- Medidas da caixa: campos Altura/Largura/Comprimento do anúncio; em branco, uma caixa padrão pelo peso
  (`defaultBox` em `server/services/shipping.js`).

## Shopee pela planilha (enquanto a loja não está ligada)

Tela **Planilha da Shopee** (`#/planilha-shopee`): todo anúncio marcado para a Shopee entra sozinho. Aprovado e
completo → **Baixar planilha** → subir no painel do vendedor (Meus Produtos, adicionar em massa) → **Já subi**.

- Modelo oficial em `server/assets/shopee-modelo-2026-12-16.xlsx` (baixado do painel da loja). Se a Shopee recusar o
  arquivo por modelo antigo, baixe outro, troque em `server/assets/` e no nome em `server/integrations/shopee-sheet.js`.
- Vão: nome, descrição, SKU, preço, estoque, código de barras (só se conferir), peso, medidas e até 9 fotos.
  **Categoria em branco**: a Shopee escolhe (a lista do modelo só traz as que aceitam encomenda, sem ração). Envio em
  branco: o modelo manda não editar. Dados fiscais e marca, se a Shopee pedir, são preenchidos lá.
- Fotos: `/api/shopee/fotos/…jpg` (público, JPG quadrado 1200 px), só de anúncio aprovado e marcado para a Shopee. A Shopee
  abre esse link, então a planilha tem que ser baixada do portal publicado, não do computador.
- Peso e medidas **estimados pela IA** não ficam prontos sozinhos: alguém confere em "Conferir peso e medidas".
- Avisos (`alertsOf`; não bloqueiam, mas começam desmarcados): acima do limite da Agência Shopee (30 kg, 120 cm de lado,
  200 cm na soma), nome de remédio ou veneno, primeira foto repetida em outro anúncio da Shopee.
- NCM e os outros dados da nota têm coluna no modelo, mas o conector do UniPlus ainda não os envia: vão em branco.
- "Já subi" põe como à venda à mão (`viaSheet`): preço e estoque não mudam sozinhos. Ligando a loja depois, cole o
  link do anúncio em "Deixar no automático".

## Shopee
### Ligar (uma vez)
1. Conta: https://open.shopee.com → Sign up (o e-mail não pode ser trocado depois). Perfil em
   https://open.shopee.com/console/app: **Shopee Seller → Registered Business Seller**, com o CNPJ da loja e a
   conta da loja na Shopee (pede pelo menos 1 venda nos últimos 30 dias). A análise leva até 3 dias úteis.
2. App: Console → App List → criar **Seller In-House System** (a categoria não muda depois). Redirect URL
   Domain: `portal-shopping-rural.vercel.app`. O App nasce com chave de teste; **Go Live** libera a de verdade.
3. Vercel: `SHOPEE_PARTNER_ID` e `SHOPEE_PARTNER_KEY` (e `SHOPEE_SANDBOX=true` só com a chave de teste); publicar.
4. Portal: Ajustes → Conexões → **Ligar a loja** e autorizar. Vale até 365 dias; depois, ligar de novo.

### Como funciona
- **Colocar à venda**: na ficha (confere nome, categoria, marca, peso/medidas e o que a categoria obriga) ou em
  Marcar vários (usa as sugestões da Shopee; o que faltar dado fica de fora, com o motivo). Fotos viram JPG
  1200×1200 com fundo branco, até 9. Dados fiscais são opcionais e nunca inventados.
- **Preço e estoque**: `integrations/shopeeSync` guarda como cada anúncio deve estar e o que já foi mandado.
  Vai na hora quando o UniPlus ou o preço muda; o que falhar é tentado de novo (a cada 10 min, com a batida do
  conector) e aparece como aviso no anúncio. Conferência completa 1x por dia (cron) ou em "Atualizar agora".
- **Anúncio que já existe lá**: "Já anunciei"/"Deixar no automático" com o link. Com variações dentro do anúncio,
  continua à mão.
- **Promoções**: continuam como tarefa; a equipe cadastra na Central de Marketing da Shopee.
- **Pedidos**: entram em Pedidos (últimos 15 dias na primeira vez), com aviso no celular das vendas novas. Só
  usuário, cidade e estado do comprador são guardados. Etiqueta, nota e envio: painel da Shopee.
- **Estoque compartilhado**: a venda da Shopee só baixa do UniPlus quando a loja lança. Até lá, uma mudança no
  UniPlus regrava na Shopee um número que ainda conta essa peça: lance as vendas no mesmo dia.
- Tokens cifrados em `secrets/shopee` (coleção fechada). Trocar a Partner Key obriga a ligar a loja de novo.

### Ainda não conferido com uma loja de verdade
Os nomes dos campos de produto e pedido vieram de um SDK público (a documentação oficial pede login). Antes de
mandar muitos: ligar, colocar 1 produto, conferir no painel, mudar o preço e o estoque e tirar.
Sem IP fixo (Vercel), a Shopee pode esconder dados do comprador; o portal não depende deles.
Para ver as telas sem conta: `node tests/helpers/fake-shopee.js` e o portal em modo demo com `SHOPEE_API_URL`,
`SHOPEE_AUTH_URL`, `SHOPEE_PARTNER_ID` e `SHOPEE_PARTNER_KEY` desse arquivo.

## Mercado Livre
Autorizado pela loja em 30/12/2026. Sem a conta ligada continua à mão (anuncia no painel e registra o link).

### Ligar (uma vez)
1. App no https://developers.mercadolivre.com.br com a conta da loja: "SR Portal de Anuncios 2026", Authorization Code +
   Refresh Token + PKCE, retorno `https://portal-shopping-rural.vercel.app/conexao-mercado-livre`. Nome com a marca da
   loja é recusado. A análise leva até 3 dias úteis.
2. Vercel: `MERCADOLIVRE_CLIENT_ID` e `MERCADOLIVRE_CLIENT_SECRET`; publicar.
3. Portal: Ajustes → Conexões → **Ligar a loja**, com a conta principal (a de colaborador não autoriza). O acesso dura
   6 h e o portal renova sozinho; a renovação vence depois de 6 meses sem uso.

### Como funciona
- Mesmo caminho da Shopee: ficha, Marcar vários, Publicar sozinho, preço e estoque na hora, Pedidos.
- **Tipo de anúncio**: Clássico (comissão menor) por padrão; o último escolhido vale para os próximos.
- **Características obrigatórias**: vêm do que já está no anúncio. No automático, a IA completa só com o que o anúncio diz
  (`pickOptions`); o que faltar fica com o motivo no cartão. Medida fora da lista fica em branco.
- **Sem código de barras**: vai com "Outro motivo" (`EMPTY_GTIN_REASON`). Com ele, o anúncio aparece melhor.
- **Sem repetir**: antes de criar, procura anúncio da loja com o mesmo SKU. Se achar, pede para usar o número dele.
- **Título**: contas com a etiqueta `user_product_seller` mandam `family_name`, e o Mercado Livre monta o título.
- **Sem estoque**: ele pausa e volta sozinho. "Tirar" pausa. Encerrado não volta: o portal cria outro.
- 1x por dia confere se algum anúncio foi parado por lá (`statusError` no cartão).
- **Frete grátis** pode ser obrigatório acima de um preço, e a loja paga uma parte: o "Você recebe" do portal não
  desconta isso.
- **Pedidos**: a busca não traz os cancelados, por isso os que estão em andamento são conferidos um a um
  (`integrations/mercadolivre.openOrders`). Só apelido, cidade e estado do comprador são guardados.
- Tokens cifrados em `secrets/mercadolivre`. Trocar a Client Secret obriga a ligar de novo.

### Ainda não conferido com a conta de verdade
Feito pela documentação oficial e testado com um Mercado Livre de mentira. Antes de mandar muitos: ligar, colocar 1
produto, conferir no painel, mudar preço e estoque e tirar. Para ver as telas sem conta:
`node tests/helpers/fake-mercadolivre.js` e o portal em modo demo com `MERCADOLIVRE_API_URL`, `MERCADOLIVRE_AUTH_URL`,
`MERCADOLIVRE_CLIENT_ID` e `MERCADOLIVRE_CLIENT_SECRET` desse arquivo.

- Taxas: ajuste em **Canais e taxas** (comissão, tarifa fixa e "tarifa só abaixo de").

## Google Analytics 4
1. Ativar a "Google Analytics Data API" no projeto do Google Cloud da conta de serviço. Sem
   `GOOGLE_SERVICE_ACCOUNT_JSON`, o portal usa a conta do Firebase (`FIREBASE_SERVICE_ACCOUNT_JSON`,
   projeto `portalspr-e0490`) — não precisa criar outra chave. O cartão em Conexões mostra o e-mail.
2. GA4 → Administrador → Gerenciamento de acesso à propriedade → adicionar o e-mail da conta de serviço como **Leitor**.
3. Variáveis: `GA4_PROPERTY_ID` (número da propriedade, não o `G-…`) e, só se for outra conta,
   `GOOGLE_SERVICE_ACCOUNT_JSON` (JSON em uma linha).
4. Métricas usadas: `sessions`, `totalUsers`, `keyEvents`, `totalRevenue`, por `sessionDefaultChannelGroup`.
5. No site próprio, instale a tag do GA4 e marque a compra (`purchase`) como evento-chave.

## Google Ads
1. Developer token (Central de API da conta MCC), app OAuth (client id/secret) e refresh token da conta.
2. Variáveis: `GOOGLE_ADS_CUSTOMER_ID`, `GOOGLE_ADS_LOGIN_CUSTOMER_ID` (se acessar via MCC),
   `GOOGLE_ADS_DEVELOPER_TOKEN`, `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`, `GOOGLE_ADS_REFRESH_TOKEN`,
   `GOOGLE_ADS_API_VERSION` (padrão `v20`; atualize se o Google descontinuar).
3. Consulta GAQL em `fetchGoogleAds()`: custo, impressões, cliques e conversões por campanha, últimos 30 dias.

## Meta Ads e Lead Ads
1. Gerenciador de Negócios → Usuários do sistema → gerar token com `ads_read` para a conta de anúncios.
2. Variáveis: `META_AD_ACCOUNT_ID` (com ou sem `act_`), `META_ACCESS_TOKEN`, `META_API_VERSION` (padrão `v21.0`).
3. Leads: token da **página** com `leads_retrieval` em `META_PAGE_ACCESS_TOKEN` e os IDs dos formulários em
   `META_LEAD_FORM_IDS` (separados por vírgula). Importação incremental desde a última sincronização;
   leads repetidos (mesmo telefone/e-mail) viram comentário. Para tempo real, assine o webhook `leadgen` da página.

## Entrada de leads (formulário do site, WhatsApp, Zapier/Make)
- `LEADS_WEBHOOK_TOKEN` = um segredo longo. Ferramenta envia:
  `POST /api/leads/inbound` com `Authorization: Bearer <token>` e JSON
  `{ "name", "phone", "email", "source", "message", "campaign", "utm_source", "utm_medium", "utm_campaign" }`.
- `source` aceita os valores de `LEAD_SOURCES` (domain.js); `campaign` aceita nome ou ID da campanha.
- **Não** coloque o token em página pública (JavaScript do site). Use o servidor do site como intermediário.

## Agente de IA dos anúncios (Anthropic / Claude)
- Liga com `ANTHROPIC_API_KEY` na Vercel (console.anthropic.com → API Keys; crédito em Billing; limite de
  gasto por mês em Limits). `AGENT_MODEL` troca o modelo (padrão `claude-sonnet-5-6`, mais preciso; o econômico é
  `claude-haiku-5-5`). Se a variável já existir na Vercel, vale o que está lá.
- Quando o dono manda preparar (um ou vários), cada anúncio entra na fila do agente (`agent.status`
  `pending` → `running` → `done`/`failed`) e roda em segundo plano depois da resposta (`waitUntil`):
  1. pesquisa na internet (ferramentas `web_search_20250305` e `web_fetch_20250910`, até 6 buscas e 4
     páginas; com código de barras, começa por ele) e um relatório com as páginas do produto exato;
  2. o portal abre essas páginas e tira as fotos (JSON-LD `Product.image`, `og:image`, galerias), baixa as
     de pelo menos 300 px (até 3 MB, só https e endereço público);
  3. o Claude olha as fotos e devolve o anúncio em JSON fixo (`output_config.format`);
  4. grava só o que estava em branco (nada que a equipe preencheu é trocado), deixa em **Preparando**
     e avisa Vendas na internet;
  5. segunda conferência, em outra conversa: mesmo produto, tamanho, fotos, texto e se as medidas vieram mesmo de uma
     página. O tamanho do título também é comparado com o do sistema por conta simples (`sizeConflict`). As dúvidas
     ficam em `agent.doubts`.
- **Publicar sozinho** (Ajustes → Equipe, só o dono; desligado por padrão): vale para o que for mandado vender por quem pode
  aprovar e, na hora em que o dono liga, para o que já estava pendente (`includePending`; menos o que ele devolveu para
  corrigir). O pendente que ainda não foi para aprovação passa de novo pelo agente, para ter a segunda conferência. Sem dúvida: aprova em nome dessa pessoa, entra no site e, com a conta ligada, na Shopee e no Mercado Livre.
  Com dúvida (inclusive medida estimada, remédio ou veneno em marketplace): grupo "Precisa de você"; quem corrige toca em
  "Colocar à venda". Nunca repete na Shopee o que já saiu numa planilha. A recusa fica no cartão.
- A fila anda sem ninguém no portal: a batida do conector (`agentTick`, no máximo 1 leitura a cada 2 min) retoma o que sobrou.
- Código de barras da unidade: o portal já aceita `codigo_barras` (ou `ean`) por produto, mas a API local da loja e o
  conector instalado lá ainda precisam mandar. Sem ele, a pesquisa vai pelo nome.
- Custo de cada anúncio em `agent.costUsd` (tabela de preços em `listing-agent.js`, lida em 30/12/2026) e
  total do mês no cartão da tela **Conexões**. Erro de chave ou de crédito aparece lá também.
- O que não couber nos 300 s de uma chamada continua quando alguém abre **Anúncios**, na próxima escolha
  ou no Cron diário. Na ficha: "Preparar com IA", "Tentar de novo" e "Pesquisar de novo".
- Aprovar um anúncio já o coloca à venda no site (se os dados do site estiverem completos). Na Shopee
  e no Mercado Livre, com a conta ligada, é um toque em "Colocar à venda".

## Atualização automática dos indicadores
- No servidor da loja: a cada `METRICS_SYNC_HOURS` (padrão 6). `0` desliga.
- Na Vercel: o Cron Job de `vercel.json` chama `GET /api/cron/metrics` todo dia às 9h UTC (6h em Brasília)
  e atualiza as fontes ligadas. Com `CRON_SECRET` na Vercel, a rota exige esse segredo (a Vercel manda
  sozinha); sem ele, só aceita o agendador da Vercel (`user-agent: vercel-cron/…`) e não repete em menos de 6 h.
  O botão "Buscar dados agora" em Resultados continua valendo a qualquer hora.
