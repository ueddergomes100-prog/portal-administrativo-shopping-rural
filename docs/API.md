# API do portal

Base: `/api`. JSON em ambos os sentidos. Autenticação: `Authorization: Bearer <token>`
(token da sessão local ou ID token do Firebase). Erros: `{ "error": "mensagem em pt-BR", "details"?: {...} }`
com status 400 (validação), 401 (sessão), 403 (papel), 404, 409 (conflito), 429 (tentativas), 500.

Fonte: `server/router.js`. Regras: `server/services/*`. Papéis: `owner`, `manager`, `marketing`, `site`, `cashier` (só as rotas marcadas com `cashier: true`; clube em `docs/CLUBE.md`).
"Aprovador" = dono ou gerente com `canApprove: true`.

## Público

| Método | Rota | O que faz |
|---|---|---|
| GET | `/health` | Servidor no ar e modo de dados |
| GET | `/config` | `backend`, `needsSetup`, `mediaAvailable`, configuração pública do Firebase |
| POST | `/auth/setup` | (local) cria o primeiro dono — só funciona sem usuários. `{name,email,password}` → `{token,user}` |
| POST | `/auth/login` | (local) `{email,password}` → `{token,user}`. 6 erros em 10 min bloqueiam |

## Sessão e equipe

| Método | Rota | Quem | O que faz |
|---|---|---|---|
| GET | `/auth/me` | todos | pessoa logada + `workflow: { split }` ("Cada um faz a sua parte") |
| GET | `/dashboard` | todos | trilha, "Sua vez" por papel, contagens, integrações, últimas ações (dono/gerente) |
| GET | `/live` | todos | telas ao vivo: `{ live: { at, changes: { chave: quando } } }` (`settings/live`). Modo local/demonstração e reserva; na nuvem o navegador escuta o documento no Firestore. Todo POST/PUT/PATCH/DELETE que muda algo atualiza esse documento antes de responder |
| POST | `/push/tokens` | todos | liga os avisos no celular neste aparelho: `{ token, device? }` (token do Firebase Cloud Messaging) |
| POST | `/push/forget` | todos | desliga neste aparelho: `{ token }` (também ao sair do portal) |
| POST | `/push/test` | todos | manda um aviso de teste para os aparelhos da própria pessoa; erro se nenhum estiver ligado |

`GET /config` traz `push: { vapidKey }` quando os avisos estão ligados na loja (nuvem + `FIREBASE_WEB_VAPID_KEY`); senão `null`.
| GET | `/users` | todos | dono/gerente: lista completa; demais: diretório mínimo (id, nome, papel) |
| POST | `/users` | dono | `{name,email,role,password,canApprove?}` (no Firebase cria a conta no Auth) |
| PATCH | `/users/:id` | dono; a própria pessoa (nome/senha) | `{name?,role?,active?,canApprove?,password?}` — impede remover o último dono ativo |

## Catálogo (UniPlus)

| Método | Rota | Quem | O que faz |
|---|---|---|---|
| GET | `/products?search&filter&category&page&pageSize` | todos | `filter`: `not_selected`, `in_queue`, `in_stock`, `stockout`, `missing` |
| GET | `/products/:id` | todos | um produto |
| POST | `/products/sync` | dono, gerente | sincroniza agora (só no servidor da loja) |
| POST | `/connector/uniplus/catalog` | conector (`CONNECTOR_TOKEN`) | `{items:[...]}` no formato do UniPlus ou já mapeado |

## Fila de publicação

| Método | Rota | Quem | O que faz |
|---|---|---|---|
| GET | `/queue?stage&lite` | todos | itens com `transitions` e `can` calculados para quem pede. `lite=1` (tela Anúncios): sem descrição, histórico e notas do agente; `content` só com `title` e a 1ª foto |
| POST | `/queue` | aprovador | coloca à venda: `{productId, channels:[{id, price, promoPrice?}], promoStart?, promoEnd?, priority, notes, campaignId}` — servidor calcula `fee`, `net`, `margin` por canal |
| POST | `/queue/bulk` | quem prepara¹ | cadastro em grade, até 30: `{items:[{productId, price, content}], publish}` — escolhe (aprovador), grava conteúdo, manda para aprovação e, com `publish` e aprovador, aprova e coloca no site. Devolve `{results:[{productId, ok, id?, stage?, url?, error?}]}`; catálogo refeito uma vez |
| POST | `/queue/bulk-select` | aprovador | "Mandar preparar" vários, até 30: `{productIds, channels:[id], priority?, notes?, campaignId?}` — cada um entra como "Escolhido" com o preço da loja em cada lugar. Devolve `{results:[{productId, ok, id?, name?, error?}]}` |
| POST | `/queue/variations` | quem prepara¹ ou aprovador | `{ids}` (até 150) → `{rows:[{id, name, stage, current, blocked, options}], without}` |
| POST | `/queue/bulk-sell-as` | quem prepara¹ ou aprovador | `{changes:[{id, packageId}], prepare?, ids?}` — troca as variações; com `prepare`, manda TODOS os `ids` em Escolhido/Preparando para o agente (os que a IA já preparou só se a variação mudou) |
| POST | `/queue/bulk-agent` | quem prepara¹ ou aprovador | `{ids}` → `{queued, skipped}` |
| POST | `/queue/review-list` | todos | `{ids}` → `{rows:[{id, name, stage, title, imageRefs, price, sellAs, agent, missing[], canEdit, canAgent, canSend, canApprove}]}` (conferir vários) |
| POST | `/queue/bulk-send` | quem prepara¹ | `{items:[{id, send, title?, imageRefs?}]}` — salva título/fotos e manda os `send` para aprovação; um aviso só. `{results:[{id, ok, name, stage?, error?}]}` |
| POST | `/queue/bulk-approve` | aprovador | `{ids}` — aprova os que estão em aprovação (entram no site na hora); um aviso só para Vendas na internet. `{results:[{id, ok, name, stage?, onSite?, error?}]}` |
| GET | `/queue/:id` | todos | item + `mediaCheck` (fotos existem em media/?) |
| PATCH | `/queue/:id/pricing` | aprovador | mesmos campos (canais, preços, prioridade, campanha) |
| PATCH | `/queue/:id/content` | quem prepara¹ | `{title, description, seoTitle, seoDescription, category, imageRefs[], siteNotes}` — muda "Selecionado" para "Em preparação" |
| POST | `/queue/:id/transition` | conforme `QUEUE_TRANSITIONS` | `{to, note?}` — "review" exige título, descrição ≥ 30 e foto; ajustes/bloqueio exigem `note` |
| POST | `/queue/:id/agent` | quem prepara¹ ou aprovador | pede para o agente de IA preparar fotos e texto (etapas Escolhido/Preparando; precisa de `ANTHROPIC_API_KEY`). Roda em segundo plano; acompanhe por `item.agent` (`status`, `notes`, `sources`, `costUsd`, `error`) |
| POST | `/queue/:id/site` | quem prepara¹ | publica no catálogo do site próprio (gera `slug` e link). Aprovar (`transition` → `approved`) já faz isso sozinho quando os dados do site estão completos |
| POST | `/queue/:id/listings/:channel` | quem prepara¹ | registra anúncio feito à mão em marketplace: `{url (https), externalId?, note?}` |
| DELETE | `/queue/:id/listings/:channel` | quem prepara¹ | tira do site / pausa no marketplace (`auto`) / desfaz o registro feito à mão. `item.warning` se ele não respondeu |
| GET | `/queue/:id/:market?category=` | quem prepara¹ | `market`: shopee ou mercadolivre. Sugestões: `{name, category, suggested[], brand, brandNames[], attributes[], box, tax, price, stock, missing[]}`; no Mercado Livre também `listingType, listingTypes, brandRequired` (e `tax: null`) |
| POST | `/queue/:id/:market` | quem prepara¹ | cria ou atualiza o anúncio: `{name, categoryId, brand, attributes:{id:{values[],unit?}}, box?, tax?, listingType?}` ou `{auto:true}` (sugestões) |
| GET | `/shopee/sheet` | quem prepara¹, quem aprova | planilha da Shopee: `{linked, canUse, items:[{id,name,group,reasons,alerts,photos,price,stock,box,boxEstimated,sheetAt,priceChanged}]}`; `group`: ready, box, fix, sent, preparing |
| POST | `/shopee/sheet` | quem prepara¹ | `{ids}` → `{filename, data (base64 .xlsx), count, left}` e anota `sheetAt` |
| POST | `/shopee/sheet/boxes` · `/shopee/sheet/done` | quem prepara¹ | `{items:[{id, box}]}` peso e medidas · `{ids}` "já subi" |
| GET | `/shopee/fotos/:id/:chave.jpg` | público | foto do anúncio em JPG (só aprovado e marcado para a Shopee) |
| GET | `/shopee/categories?search=` | dono, gerente, vendas na internet | categorias finais da Shopee |
| POST | `/shopee/link` · `/shopee/link/finish` | dono, gerente, vendas na internet | `{url}` para autorizar · `{code, shopId, state}` da volta |
| DELETE | `/shopee/link` | dono, gerente | desliga a loja |
| POST | `/shopee/sync` | dono, gerente, vendas na internet | busca pedidos e confere preço e estoque: `{received, sent, failed}` |
| — | `/mercadolivre/categories` · `/link` · `/link/finish` · `/sync` | iguais aos da Shopee | a volta traz `{code, state}` |

¹ **Quem prepara** (`isPreparer` em `domain.js`): site, dono e gerente; com "Cada um faz a sua parte" ligado
(`settings/workflow`), só site.

## Site próprio (contrato completo em docs/SITE.md)

| Método | Rota | Acesso | O que faz |
|---|---|---|---|
| GET | `/catalog` e `/store/catalog` | público (CORS por `STORE_ALLOWED_ORIGINS`) | `{ products }` no formato `Product` do site |
| POST | `/catalog/stock-check` e `/store/catalog/stock-check` | público | `[{ productId, requested, available }]` |
| GET | `/store/catalog/:slug` | público | um produto |
| GET | `/store/images/<caminho>` | público | foto de produto publicado |
| POST | `/store/orders` | `STORE_API_TOKEN` | cria/atualiza pedido (`Order` do site) |
| GET | `/store/orders/:id` | `STORE_API_TOKEN` | pedido com andamento atual (para o site) |
| PATCH | `/store/orders/:id` | `STORE_API_TOKEN` | `{ status?, payment? }` vindo do gateway |
| POST | `/store/contact`, `/store/newsletter`, `/store/restock-alerts` | `STORE_API_TOKEN` | viram leads |
| POST | `/store/shipping/quote` | `STORE_API_TOKEN` | `{cep, items:[{sku,qty}], city?, state?}` → `{options, notices, subtotal}` (docs/SITE.md) |

Erros dessas rotas trazem `message` (campo que o site lê) além de `error`.

## Canais e taxas

| Método | Rota | Quem | O que faz |
|---|---|---|---|
| GET | `/settings/channels` | todos | canais com `percent`, `fixed`, `fixedBelow`, `integration`, `active` |
| PUT | `/settings/channels` | dono | `{items:[...]}` substitui a tabela (auditado) |
| GET | `/settings/workflow` | todos | `{ workflow: { split } }` — "Cada um faz a sua parte" |
| PUT | `/settings/workflow` | dono | `{ split }` — ligar exige alguém ativo em "Vendas na internet" (auditado) |
| GET | `/settings/categories` | todos | `{ items: [{id,name,short,icon,active}], usage }` (usage só para dono/gerente) |
| PUT | `/settings/categories` | dono, gerente | `{ items, moves: { idApagado: idDestino } }` — ordem = ordem no site (auditado) |
| GET | `/settings/campaign` | dono, gerente, marketing | `{ items: { 'black-friday', natal, 'ano-novo' }, saved, live, products }` — campanha do site por tema + produtos do site para escolher |
| PUT | `/settings/campaign` | dono, gerente, marketing | `{ items: { [tema]: { enabled, startsAt, endsAt, title, subtitle, heroSkus, popup } } }` (auditado; ver docs/SITE.md › `campaign`) |
| GET | `/settings/shipping` | todos | regras de frete + `storeCity` (cidade do CEP da loja) + `melhorEnvio: {configured, sandbox, demo}` |
| PUT | `/settings/shipping` | dono, gerente | `{originCep, pickup, motoboy:{enabled, zones:[{cities:[{city,state,ibge?}], tiers:[{from,price}], minOrder, freeFrom, days}]}, carriers}` (auditado; `areas[]` antigo ainda aceito) |
| POST | `/shipping/simulate` | dono, gerente | `{cep, subtotal, weightKg, settings?}` — testa um CEP com as regras da tela |
| GET | `/shipping/cities?uf=MG` | dono, gerente | `{state, items:[{ibge, city, near}]}` — cidades do IBGE (`near` = região imediata); sem internet, `offline: true` |
| GET | `/shipping/place?cep=` | dono, gerente | `{place: {city, state, ibge} ou null}` — cidade de um CEP (ViaCEP) |

## Indicadores e entrada de leads

| Método | Rota | Quem | O que faz |
|---|---|---|---|
| GET | `/metrics` | todos | último resumo guardado de `ga4`, `googleads`, `metaads` |
| POST | `/metrics/:source/sync` | dono, gerente, marketing | busca agora no provedor |
| GET | `/cron/metrics` | Cron da Vercel (`CRON_SECRET` ou `user-agent: vercel-cron/…`) | atualiza todas as fontes ligadas; `{ synced: { fonte: 'ok' \| 'pulado' \| erro } }` |
| POST | `/leads/inbound` | ferramentas (`LEADS_WEBHOOK_TOKEN`) | cria lead ou comenta no existente (mesmo telefone/e-mail); com cara de robô entra como `spam`; `antiBot` opcional (docs/SITE.md) |
| POST | `/leads/import-meta` | dono, gerente, marketing | importa leads dos formulários do Meta |
| POST | `/leads/bot-check` | dono, gerente | passa o filtro de robôs nos leads "Novo" que chegaram sozinhos → `{ checked, moved }` (auditado) |

## Campanhas, promoções, artes, leads

`:entity` ∈ `campaigns`, `promotions`, `arts`, `leads`.

| Método | Rota | O que faz |
|---|---|---|
| GET | `/:entity?status&campaignId` | lista com `transitions` e `can` |
| POST | `/:entity` | cria (campos em `server/services/marketing.js`, funções `read*`) |
| GET | `/:entity/:id` | um registro |
| PATCH | `/:entity/:id` | edita (promoção aprovada volta a rascunho e sai do site) |
| DELETE | `/:entity/:id` | dono/gerente; campanha/promoção com artes ligadas não pode; promoção aprovada não (cancelar) |
| GET | `/promotions/candidates?channels&search&ids&productId` | anúncios à venda nesses lugares, com o preço de cada lugar |
| POST | `/promotions/:id/channel-task` | dono, gerente, vendas na internet — `{ channel }`: "já cadastrei/tirei" na Shopee/ML |
| POST | `/:entity/:id/transition` | `{to, note?, channels?, channelNote?}` (`channels` ao registrar publicação de arte) |
| POST | `/:entity/:id/notes` | `{text}` comentário |
| PATCH | `/arts/:id/file` | `{fileRef}` caminho relativo dentro de `media/` |

Campos principais:
- **campaigns**: `name, objective, description, start, end, channels[], budget, ownerId, productIds[]` (+ `products[]` com nome/SKU guardados)
- **promotions**: `name, description, start, end, campaignId, channels[], items[{queueId, prices: {canal: preçoDaPromoção}}]` (preço normal vem do anúncio de cada lugar; salvo como `channels: {canal: {regularPrice, promoPrice}}`; `channelTasks` dos marketplaces)
- **campaigns/promotions (criação)**: `art: {requested: true, title?, format, deadline, priority, assigneeId, briefing}` cria o pedido de arte ligado; a resposta traz `createdArtId`
- **arts**: `title, originType ('campaign'|'promotion'|'product'), originId, briefing, format, deadline, priority, assigneeId`
- **leads**: `name, email, phone, source, campaignId, assigneeId, value, interest, status`

## Pedidos, integrações, histórico, arquivos

| Método | Rota | Quem | O que faz |
|---|---|---|---|
| GET | `/orders` | todos | `{connected, orders}` com `transitions` permitidas para quem pede |
| POST | `/orders/:id/move` | dono, gerente, site | `{to, trackingCode?, note?}` — separando, pronto_retirada, enviado (rastreio), entregue, cancelado (motivo) |
| GET | `/integrations` | todos | estado real + nomes das variáveis que faltam (nunca valores) |
| PATCH | `/integrations/:id` | dono, gerente | preferências não secretas (`storeUrl`, `notes`) |
| GET | `/audit?entity&entityId&limit` | dono/gerente (completo); todos com `entityId` | histórico |
| GET | `/media?search` | todos | arquivos em `media/` (só no servidor da loja) |
