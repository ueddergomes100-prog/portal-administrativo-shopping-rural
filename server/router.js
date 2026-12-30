// Todas as rotas da API em um só lugar. Usado pelo servidor local (server.js)
// e pela função serverless da Vercel (api/index.js). Lista documentada em docs/API.md.
import { config } from './config.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HttpError, sendJson, readJsonBody, notFound, forbidden, badRequest, unauthorized } from './http.js';
import { authenticate, authenticateConnector, loginLocal, loginDemo, setupFirstOwner, needsSetup, publicUser, requireRole } from './auth.js';
import { listAudit, audit } from './audit.js';
import { listProducts, getProduct, forUser } from './services/products.js';
import { listQueue, getQueueItem, selectProduct, updatePricing, updateContent, transitionQueue, publishToSite, recordListing, removeListing, bulkPrepare, bulkSelect, requestAgent, changeSellAs, variationsFor, bulkSellAs, bulkAgent, repairPhotoRefs, reviewList, bulkSendForApproval, bulkApprove, marketForm, publishToMarket, includePending, pendingForAuto } from './services/queue.js';
import * as shopeeLink from './services/shopee-link.js';
import * as mercadoLivreLink from './services/mercadolivre-link.js';
import { MARKET_SERVICES } from './services/markets.js';
import { sheetScreen, downloadSheet, confirmSheet, saveSheetBoxes, sheetPhoto } from './services/shopee-sheet.js';
import { shopeeTick, shopeeDaily, syncShopeeNow } from './services/shopee-orders.js';
import { mercadoLivreTick, mercadoLivreDaily, syncMercadoLivreNow } from './services/mercadolivre-orders.js';
import { runInBackground as runListingAgent, agentEnabled, agentTick } from './services/listing-agent.js';
import {
  listCatalog, getCatalogItem, stockCheck, siteImage, upsertSiteOrder, updateSiteOrder, getSiteOrder, moveOrder,
  siteContact, siteNewsletter, siteRestockAlert
} from './services/store.js';
import { listRecords, getRecord, createRecord, updateRecord, transitionRecord, addNote, setArtFile, removeRecord } from './services/marketing.js';
import { listUsers, createUser, updateUser } from './services/users.js';
import { listOrders } from './services/orders.js';
import { getChannels, updateChannels, getWorkflow, updateWorkflow } from './services/settings.js';
import { campaignScreen, updateSiteCampaigns } from './services/site-campaign.js';
import { updateShippingSettings, shippingStatus, quoteForSite, simulateShipping, shippingScreen, citiesOf, placeOf } from './services/shipping.js';
import { listSiteCategories, updateSiteCategories } from './services/categories.js';
import { promotionCandidates, markChannelTask } from './services/promotion-channels.js';
import { listMetrics, syncMetrics, syncAllMetrics } from './services/metrics.js';
import { receiveLead, importMetaLeads, recheckLeads } from './services/leads-inbound.js';
import { listIntegrations, updateIntegrationSettings } from './services/integrations.js';
import { dashboard } from './services/dashboard.js';
import { syncUniplusOnce, saveCatalog, mapProduct, recordUniplusHeartbeat } from './integrations/uniplus.js';
import { listMedia, mediaAvailable } from './media.js';
import { saveUpload, storageDriver } from './files.js';
import { withLive, flushLive } from './live.js';
import { pushConfig, savePushToken, removePushToken, testPush } from './services/push.js';
import {
  clubConfig, clubScreen, updateClubRules, receiveCheckout, deskNow, signup, login as clubLogin, logout as clubLogout, authenticateMember, memberView, limitByAddress,
  updateProfile, changePassword, deleteAccount, redeem, receiveSales, findMember, useBalance, undoUse, resetMemberPassword
} from './services/club.js';
import { claimReceipt, receiptStatus, receiveReceipts } from './services/club-receipts.js';
import { saveDevice, removeDevice } from './services/club-notices.js';
import { walletLink, downloadPass, stampsImage, registerPass, unregisterPass, changedPasses, latestPass } from './services/club-wallet.js';
import { getStore, C } from './store/index.js';

const ENTITY = '(campaigns|promotions|arts|leads)';
// Muda a cada publicação na Vercel (no computador, a cada vez que o servidor liga).
const APP_VERSION = process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_GIT_COMMIT_SHA || `local-${Date.now()}`;
// Catálogo: a CDN da Vercel guarda por 30 s e serve a versão anterior enquanto atualiza.
const CATALOG_CACHE = 'public, max-age=0, s-maxage=30, stale-while-revalidate=300';

// Endereço deste portal visto por quem chamou (para links que outro sistema abre).
function originOf(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const local = /^(localhost|127\.0\.0\.1)(:|$)/.test(host);
  return `${local ? 'http' : 'https'}://${host}`;
}

// [método, padrão, handler, opções]. `:nome` vira parâmetro.
// auth: 'member' = sócio do clube (app); 'user' (padrão) | 'public' | 'connector' | 'leads' (LEADS_WEBHOOK_TOKEN) | 'store' (STORE_API_TOKEN).
// cashier: true = o papel Caixa também pode. Sem isso, ele é recusado: o computador do caixa fica à vista de muita gente.
const routes = [
  ['GET', '/api/health', () => ({ ok: true, backend: config.backend, time: new Date().toISOString() }), { auth: 'public' }],
  // Versão publicada: o app aberto no celular compara com a dele e se atualiza (ver app.js).
  // Não lê o banco — pode ser chamado a cada poucos minutos sem custo.
  ['GET', '/api/version', () => ({ version: APP_VERSION }), { auth: 'public' }],
  ['GET', '/api/config', async () => ({
    version: APP_VERSION,
    backend: config.backend,
    demo: config.demo,
    needsSetup: await needsSetup(),
    mediaAvailable: mediaAvailable(),
    storage: storageDriver(),
    firebase: config.backend === 'firestore' ? config.firebase.web : null,
    push: pushConfig()
  }), { auth: 'public' }],

  // Autenticação (modo local). No modo firestore o login acontece no navegador via Firebase Auth.
  ['POST', '/api/auth/setup', ({ body }) => setupFirstOwner(body), { auth: 'public' }],
  ['POST', '/api/auth/login', ({ body }) => loginLocal(body), { auth: 'public' }],
  ['POST', '/api/auth/demo', ({ body }) => loginDemo(body), { auth: 'public' }],
  // `workflow` = { split }: "Cada um faz a sua parte" (Ajustes → Equipe) — a tela usa para saber quem prepara.
  ['GET', '/api/auth/me', async ({ user }) => ({ user: publicUser(user), workflow: await getWorkflow() }), { cashier: true }],

  ['GET', '/api/dashboard', ({ user }) => dashboard(user)],
  // Telas ao vivo: { at, changes: { chave: quando } } (server/live.js). Na nuvem o navegador escuta
  // settings/live direto no Firestore; esta rota é para o modo local/demonstração e de reserva.
  ['GET', '/api/live', async () => ({ live: (await getStore().get(C.settings, 'live')) || { at: null, changes: {} } }), { cashier: true }],

  // Avisos no celular (push): ligar/desligar neste aparelho e mandar um teste para si mesmo.
  ['POST', '/api/push/tokens', ({ user, body }) => savePushToken(user, body)],
  ['POST', '/api/push/forget', ({ user, body }) => removePushToken(user, body)],
  ['POST', '/api/push/test', ({ user }) => testPush(user)],

  ['GET', '/api/users', async ({ user }) => ({ users: await listUsers(user) })],
  ['POST', '/api/users', async ({ user, body }) => ({ user: await createUser(user, body) })],
  ['PATCH', '/api/users/:id', async ({ user, params, body }) => ({ user: await updateUser(user, params.id, body) }), { cashier: true }],

  // Catálogo (somente leitura; escrita só pelo conector UniPlus)
  ['GET', '/api/products', ({ query, user }) => listProducts(query, user)],
  ['GET', '/api/products/:id', async ({ params, user }) => ({ product: forUser(await getProduct(params.id), user) })],
  ['POST', '/api/products/sync', async ({ user }) => {
    requireRole(user, ['owner', 'manager']);
    if (config.isVercel) throw badRequest('A sincronização roda na máquina da loja (npm run connector). Aqui só mostramos o último resultado.');
    const result = await syncUniplusOnce({ full: true });
    await audit(user, { action: 'products.sync', entity: 'products', summary: `Sincronização manual do UniPlus: ${result.received ?? 0} produtos` });
    return result;
  }],
  ['POST', '/api/connector/uniplus/catalog', async ({ body }) => {
    // { items, mode: 'partial' | 'full', ids? } — o conector envia só o que mudou; lista vazia = sinal de vida.
    // Conferência completa em lotes: os produtos vão como 'partial' e, no fim, { mode: 'full', items: [], ids }
    // com todos os códigos, para o portal marcar o que sumiu do UniPlus.
    const items = Array.isArray(body.items) ? body.items.map(i => (i.basePrice !== undefined ? i : mapProduct(i))).filter(Boolean) : null;
    if (!items) throw badRequest('Envie { items: [...] }.');
    const mode = body.mode === 'partial' ? 'partial' : 'full';
    const allIds = mode === 'full' && Array.isArray(body.ids) ? body.ids.map(String) : null;
    const result = await saveCatalog(items, { mode, source: 'connector', allIds });
    if (allIds) result.received = allIds.length;
    await recordUniplusHeartbeat(result, { force: mode === 'full' });
    await shopeeTick().catch(error => console.error('[shopee] batida:', error.message)); // a cada 10 min: pedidos e o que falhou
    await mercadoLivreTick().catch(error => console.error('[mercadolivre] batida:', error.message));
    await agentTick().catch(error => console.error('[agente] batida:', error.message)); // a fila anda sem ninguém no portal
    return result;
  }, { auth: 'connector', bodyLimit: 4_000_000 }],

  // Vendas com CPF lidas do UniPlus: viram pontos e cashback de quem é do clube (docs/CLUBE.md).
  ['POST', '/api/connector/uniplus/sales', ({ body }) => receiveSales(body), { auth: 'connector', bodyLimit: 2_000_000 }],
  // Quem está comprando agora com CPF: acende a janela do caixa e avisa no celular do sócio.
  ['POST', '/api/connector/uniplus/checkout', ({ body }) => receiveCheckout(body), { auth: 'connector' }],
  // Notas que o sócio lançou no app: devolve quais procurar no UniPlus e recebe as vendas achadas.
  ['POST', '/api/connector/uniplus/receipts', ({ body }) => receiveReceipts(body), { auth: 'connector', bodyLimit: 2_000_000 }],

  // Clube (app de fidelidade). O sócio tem sessão própria, separada da equipe do portal.
  ['GET', '/api/club/config', () => clubConfig(), { auth: 'public', cors: 'club' }],
  ['POST', '/api/club/signup', ({ req, body }) => { limitByAddress(req, 'signup', 20); return signup(body); }, { auth: 'public', cors: 'club' }],
  ['POST', '/api/club/login', ({ req, body }) => { limitByAddress(req, 'login', 60); return clubLogin(body); }, { auth: 'public', cors: 'club' }],
  ['POST', '/api/club/logout', ({ req }) => clubLogout(req), { auth: 'member', cors: 'club' }],
  ['GET', '/api/club/me', ({ user }) => ({ member: memberView(user) }), { auth: 'member', cors: 'club' }],
  ['PATCH', '/api/club/me', ({ user, body }) => updateProfile(user, body), { auth: 'member', cors: 'club' }],
  ['POST', '/api/club/me/password', ({ user, body }) => changePassword(user, body), { auth: 'member', cors: 'club' }],
  ['POST', '/api/club/me/delete', ({ user, body }) => deleteAccount(user, body), { auth: 'member', cors: 'club' }],
  ['POST', '/api/club/me/device', ({ user, body }) => saveDevice(user, body), { auth: 'member', cors: 'club' }],
  ['POST', '/api/club/me/device/remove', ({ user, body }) => removeDevice(user, body), { auth: 'member', cors: 'club' }],
  ['POST', '/api/club/receipts', ({ req, user, body }) => { limitByAddress(req, 'receipt', 30); return claimReceipt(user, body); }, { auth: 'member', cors: 'club' }],
  ['GET', '/api/club/receipts/:id', ({ user, params }) => receiptStatus(user, params.id), { auth: 'member', cors: 'club' }],
  ['POST', '/api/club/redeem', ({ user, body }) => redeem(user, body), { auth: 'member', cors: 'club' }],
  // Clube no portal: regras (dono) e caixa (dono, gerente e caixa).
  // Cartão na Carteira do celular. As rotas /api/carteira/v1 são as que o iPhone chama sozinho (endereços definidos pela Apple).
  ['POST', '/api/club/me/wallet', ({ req, user, body }) => { limitByAddress(req, 'wallet', 60); return walletLink(user, body); }, { auth: 'member', cors: 'club' }],
  ['GET', '/api/club/wallet/apple/:number/:ticket', ({ params }) => downloadPass(params.number, params.ticket), { auth: 'public' }],
  ['GET', '/api/club/wallet/selos-:count(\\d+).png', ({ params }) => stampsImage(params.count), { auth: 'public' }],
  ['POST', '/api/carteira/v1/devices/:device/registrations/:type/:number', ({ req, params, body }) => registerPass(req, params, body), { auth: 'public' }],
  ['DELETE', '/api/carteira/v1/devices/:device/registrations/:type/:number', ({ req, params }) => unregisterPass(req, params), { auth: 'public' }],
  ['GET', '/api/carteira/v1/devices/:device/registrations/:type', ({ params, query }) => changedPasses(params, query.passesUpdatedSince), { auth: 'public' }],
  ['GET', '/api/carteira/v1/passes/:type/:number', ({ req, params }) => latestPass(req, params), { auth: 'public' }],
  ['POST', '/api/carteira/v1/log', ({ req, body }) => { limitByAddress(req, 'wallet-log', 60); console.warn('[carteira] aviso do iPhone:', JSON.stringify(body.logs ?? '').slice(0, 1000)); }, { auth: 'public' }],
  ['GET', '/api/settings/club', ({ user }) => clubScreen(user)],
  ['PUT', '/api/settings/club', async ({ user, body }) => ({ rules: await updateClubRules(user, body) })],
  ['GET', '/api/club/desk/now', ({ user }) => deskNow(user), { cashier: true }],
  ['POST', '/api/club/desk/find', ({ user, body }) => findMember(user, body), { cashier: true }],
  ['POST', '/api/club/desk/use', ({ user, body }) => useBalance(user, body), { cashier: true }],
  ['POST', '/api/club/desk/uses/:id/undo', ({ user, params }) => undoUse(user, params.id), { cashier: true }],
  ['POST', '/api/club/desk/members/:id/password', ({ user, params }) => resetMemberPassword(user, params.id)],

  // Fila de publicação
  ['GET', '/api/queue', async ({ user, query }) => ({ items: await listQueue(user, { stage: query.stage, lite: query.lite === '1' }) })],
  ['POST', '/api/queue', async ({ user, body }) => ({ item: await selectProduct(user, body) })],
  // Cadastro em grade: vários produtos de uma vez ({ items: [{ productId, price, content }], publish }).
  ['POST', '/api/queue/bulk', ({ user, body }) => bulkPrepare(user, body), { bodyLimit: 2_000_000 }],
  // Mandar preparar vários (dono, com "Cada um faz a sua parte"): { productIds, channels: [id], priority, notes, campaignId }.
  ['POST', '/api/queue/bulk-select', ({ user, body }) => bulkSelect(user, body)],
  ['POST', '/api/queue/variations', ({ user, body }) => variationsFor(user, body)],
  ['POST', '/api/queue/bulk-sell-as', ({ user, body }) => bulkSellAs(user, body)],
  ['POST', '/api/queue/bulk-agent', ({ user, body }) => bulkAgent(user, body)],
  ['POST', '/api/queue/repair-photos', ({ user }) => repairPhotoRefs(user)],
  ['POST', '/api/queue/review-list', ({ user, body }) => reviewList(user, body)],
  ['POST', '/api/queue/bulk-send', ({ user, body }) => bulkSendForApproval(user, body)],
  ['POST', '/api/queue/bulk-approve', ({ user, body }) => bulkApprove(user, body)],
  ['GET', '/api/queue/:id', async ({ user, params }) => ({ item: await getQueueItem(user, params.id) })],
  ['PATCH', '/api/queue/:id/pricing', async ({ user, params, body }) => ({ item: await updatePricing(user, params.id, body) })],
  ['PATCH', '/api/queue/:id/content', async ({ user, params, body }) => ({ item: await updateContent(user, params.id, body) })],
  ['POST', '/api/queue/:id/transition', async ({ user, params, body }) => ({ item: await transitionQueue(user, params.id, body) })],
  ['POST', '/api/queue/:id/sell-as', async ({ user, params, body }) => ({ item: await changeSellAs(user, params.id, body) })],
  ['POST', '/api/queue/:id/agent', async ({ user, params }) => ({ item: await requestAgent(user, params.id) })],
  ['POST', '/api/queue/:id/site', async ({ user, params }) => ({ item: await publishToSite(user, params.id) })],
  // Shopee e Mercado Livre (com a conta ligada): sugestões para conferir (?category= troca a categoria) e
  // "Colocar à venda".
  ['GET', '/api/queue/:id/:market(shopee|mercadolivre)', ({ user, params, query }) => marketForm(user, params.market, params.id, { categoryId: query.category })],
  ['POST', '/api/queue/:id/:market(shopee|mercadolivre)', async ({ user, params, body }) => ({ item: await publishToMarket(user, params.market, params.id, body) })],
  ['POST', '/api/queue/:id/listings/:channel', async ({ user, params, body }) => ({ item: await recordListing(user, params.id, params.channel, body) })],
  ['DELETE', '/api/queue/:id/listings/:channel', async ({ user, params }) => ({ item: await removeListing(user, params.id, params.channel) })],

  // API do site próprio (contrato em docs/SITE.md) — mesmos formatos do projeto do site.
  // Catálogo: leitura pública (também em /api/catalog, o caminho que o site já usa).
  ['GET', '/api/store/catalog', () => listCatalog(), { auth: 'public', cors: true, cache: CATALOG_CACHE }],
  ['GET', '/api/catalog', () => listCatalog(), { auth: 'public', cors: true, cache: CATALOG_CACHE }],
  ['GET', '/api/store/catalog/:slug', async ({ params }) => ({ product: await getCatalogItem(params.slug) }), { auth: 'public', cors: true, cache: CATALOG_CACHE }],
  ['POST', '/api/store/catalog/stock-check', ({ body }) => stockCheck(body), { auth: 'public', cors: true }],
  ['POST', '/api/catalog/stock-check', ({ body }) => stockCheck(body), { auth: 'public', cors: true }],
  ['GET', '/api/store/images/:ref(.+)', async ({ params }) => ({ __file: await siteImage(params.ref) }), { auth: 'public', cors: true }],
  // Pedidos e avisos: só o SERVIDOR do site, com STORE_API_TOKEN.
  ['POST', '/api/store/orders', ({ body }) => upsertSiteOrder(body), { auth: 'store' }],
  ['GET', '/api/store/orders/:id', ({ params }) => getSiteOrder(params.id), { auth: 'store' }],
  ['PATCH', '/api/store/orders/:id', ({ params, body }) => updateSiteOrder(params.id, body), { auth: 'store' }],
  ['POST', '/api/store/contact', ({ body }) => siteContact(body), { auth: 'store' }],
  ['POST', '/api/store/newsletter', ({ body }) => siteNewsletter(body), { auth: 'store' }],
  ['POST', '/api/store/restock-alerts', ({ body }) => siteRestockAlert(body), { auth: 'store' }],
  // Frete do checkout: motoboy por cidade, Correios/Jadlog (Melhor Envio) e retirada (docs/SITE.md).
  ['POST', '/api/store/shipping/quote', ({ body }) => quoteForSite(body), { auth: 'store' }],

  // Canais de venda e taxas
  ['GET', '/api/settings/channels', async () => ({ channels: await getChannels() })],
  ['PUT', '/api/settings/channels', async ({ user, body }) => ({ channels: await updateChannels(user, body) })],
  // Como o trabalho é dividido: { split } ("Cada um faz a sua parte"). Só o dono muda.
  ['GET', '/api/settings/workflow', async ({ user }) => ({ workflow: await getWorkflow(), pendingForAuto: await pendingForAuto(user) })],
  ['PUT', '/api/settings/workflow', async ({ user, body }) => {
    const workflow = await updateWorkflow(user, body);
    // Ligou "Publicar sozinho": o que já estava pendente entra junto (a tela avisa quantos antes de confirmar).
    return { workflow, included: body?.autopilot === true ? await includePending(user) : 0 };
  }],
  ['GET', '/api/settings/categories', ({ user }) => listSiteCategories(user)],
  ['PUT', '/api/settings/categories', ({ user, body }) => updateSiteCategories(user, body)],
  ['GET', '/api/settings/shipping', () => shippingScreen()],
  ['PUT', '/api/settings/shipping', async ({ user, body }) => ({ settings: await updateShippingSettings(user, body), ...shippingStatus() })],
  ['POST', '/api/shipping/simulate', ({ user, body }) => simulateShipping(user, body)],
  ['GET', '/api/settings/campaign', ({ user }) => campaignScreen(user, async () => (await listCatalog()).products)],
  ['PUT', '/api/settings/campaign', ({ user, body }) => updateSiteCampaigns(user, body, async () => (await listCatalog()).products)],
  ['GET', '/api/shipping/cities', ({ user, query }) => citiesOf(user, query.uf)],
  ['GET', '/api/shipping/place', ({ user, query }) => placeOf(user, query.cep)],

  // Indicadores de mídia (GA4, Google Ads, Meta Ads)
  ['GET', '/api/metrics', async () => ({ metrics: await listMetrics() })],
  ['POST', '/api/metrics/:source/sync', async ({ user, params }) => {
    requireRole(user, ['owner', 'manager', 'marketing']);
    return { report: await syncMetrics(params.source, user) };
  }],

  // Cron Job da Vercel (vercel.json): atualiza GA4/Meta/Google Ads uma vez por dia. Com CRON_SECRET,
  // exige o segredo; sem ele, só aceita o agendador da Vercel e nunca repete em menos de 6 h (inofensivo).
  ['GET', '/api/cron/metrics', async ({ req }) => {
    if (config.cronSecret) checkToken(req, {}, config.cronSecret, 'CRON_SECRET');
    else if (!String(req.headers['user-agent'] || '').startsWith('vercel-cron/')) throw forbidden('Esta rota é do agendador da Vercel.');
    const synced = await syncAllMetrics({ minAgeHours: config.cronSecret ? 1 : 6 });
    // Anúncios que ficaram na fila do agente de IA (ninguém abriu a tela desde então).
    if (agentEnabled()) await runListingAgent();
    await shopeeDaily().catch(error => console.error('[shopee] conferência diária:', error.message));
    await mercadoLivreDaily().catch(error => console.error('[mercadolivre] conferência diária:', error.message));
    return { synced };
  }, { auth: 'public' }],

  // Entrada de leads: ferramentas externas e Meta Lead Ads
  ['POST', '/api/leads/inbound', ({ body }) => receiveLead(body, { source: 'Site' }), { auth: 'leads' }],
  ['POST', '/api/leads/bot-check', ({ user }) => recheckLeads(user)],
  ['POST', '/api/leads/import-meta', async ({ user }) => {
    requireRole(user, ['owner', 'manager', 'marketing']);
    try { return await importMetaLeads(user); } catch (error) { throw badRequest(error.message, { code: error.code }); }
  }],

  // Pedidos (chegam do site próprio; a equipe move o andamento)
  ['GET', '/api/orders', ({ user }) => listOrders(user)],
  ['POST', '/api/orders/:id/move', async ({ user, params, body }) => ({ order: await moveOrder(user, params.id, body) })],

  // Integrações
  ['GET', '/api/integrations', async () => ({ integrations: await listIntegrations() })],
  ['PATCH', '/api/integrations/:id', async ({ user, params, body }) => {
    requireRole(user, ['owner', 'manager']);
    const change = await updateIntegrationSettings(params.id, body);
    await audit(user, { action: 'integrations.settings', entity: 'integrations', entityId: params.id, summary: `Atualizou preferências de ${params.id}`, ...change });
    return { integrations: await listIntegrations() };
  }],

  // Shopee e Mercado Livre: ligar a conta (a pessoa autoriza na página de lá e volta em /conexao-shopee ou
  // /conexao-mercado-livre), atualizar agora e procurar categoria.
  ...[['shopee', shopeeLink, syncShopeeNow], ['mercadolivre', mercadoLivreLink, syncMercadoLivreNow]].flatMap(([id, link, sync]) => [
    ['POST', `/api/${id}/link`, ({ user }) => link.startLink(user)],
    ['POST', `/api/${id}/link/finish`, ({ user, body }) => link.finishLink(user, body)],
    ['DELETE', `/api/${id}/link`, ({ user }) => link.unlink(user)],
    ['POST', `/api/${id}/sync`, ({ user }) => { requireRole(user, ['owner', 'manager', 'site']); return sync(); }],
    ['GET', `/api/${id}/categories`, async ({ user, query }) => { requireRole(user, ['owner', 'manager', 'site']); return { categories: await MARKET_SERVICES[id].searchCategories(query.search) }; }]
  ]),
  // Planilha "Adicionar em massa" da Shopee: lista, arquivo pronto, peso e medidas, "já subi" e as fotos
  // em JPG (públicas: é a Shopee que abre o link).
  ['GET', '/api/shopee/sheet', ({ user }) => sheetScreen(user)],
  ['POST', '/api/shopee/sheet', ({ req, user, body }) => downloadSheet(user, body, { origin: originOf(req) })],
  ['POST', '/api/shopee/sheet/boxes', ({ user, body }) => saveSheetBoxes(user, body)],
  ['POST', '/api/shopee/sheet/done', ({ user, body }) => confirmSheet(user, body)],
  ['GET', '/api/shopee/fotos/:id/:key([a-f0-9]+).jpg', ({ params }) => sheetPhoto(params.id, params.key), { auth: 'public' }],

  // Histórico
  ['GET', '/api/audit', async ({ user, query }) => {
    if (!query.entityId && !['owner', 'manager'].includes(user.role)) throw forbidden('O histórico completo é visível para dono e gerente.');
    return { entries: await listAudit({ entity: query.entity, entityId: query.entityId, limit: Number(query.limit) || 100 }) };
  }],

  // Arquivos locais (somente no servidor da loja)
  ['GET', '/api/media', ({ query }) => listMedia({ search: query.search })],
  // Envio de fotos de produto e arquivos de arte (nuvem ou media/uploads, conforme STORAGE_DRIVER)
  ['POST', '/api/uploads', async ({ user, body }) => {
    requireRole(user, ['owner', 'manager', 'marketing', 'site']);
    return { file: await saveUpload(body) };
  }, { bodyLimit: 5_000_000 }],

  // Arte: referência do arquivo local
  ['PATCH', '/api/arts/:id/file', async ({ user, params, body }) => ({ record: await setArtFile(user, params.id, body.fileRef) })],

  // Campanhas, promoções, artes e leads (genérico)
  // Promoção: anúncios à venda em cada lugar e tarefa feita à mão num marketplace (antes das rotas genéricas).
  ['GET', '/api/promotions/candidates', ({ user, query }) => promotionCandidates(user, query)],
  ['POST', '/api/promotions/:id/channel-task', async ({ user, params, body }) => {
    const { text } = await markChannelTask(user, params.id, body);
    await audit(user, { action: 'promotions.channel_task', entity: 'promotions', entityId: params.id, summary: `Promoção: ${text}` });
    return { record: await getRecord('promotions', user, params.id) };
  }],
  ['GET', `/api/:entity${ENTITY}`, async ({ user, params, query }) => ({ records: await listRecords(params.entity, user, query) })],
  ['POST', `/api/:entity${ENTITY}`, async ({ user, params, body }) => ({ record: await createRecord(params.entity, user, body) })],
  ['GET', `/api/:entity${ENTITY}/:id`, async ({ user, params }) => ({ record: await getRecord(params.entity, user, params.id) })],
  ['PATCH', `/api/:entity${ENTITY}/:id`, async ({ user, params, body }) => ({ record: await updateRecord(params.entity, user, params.id, body) })],
  ['DELETE', `/api/:entity${ENTITY}/:id`, async ({ user, params }) => { await removeRecord(params.entity, user, params.id); return { ok: true }; }],
  ['POST', `/api/:entity${ENTITY}/:id/transition`, async ({ user, params, body }) => ({ record: await transitionRecord(params.entity, user, params.id, body) })],
  ['POST', `/api/:entity${ENTITY}/:id/notes`, async ({ user, params, body }) => ({ record: await addNote(params.entity, user, params.id, body.text) })]
];

// Compila "/api/:entity(a|b)/:id" em regex com grupos nomeados.
const compiled = routes.map(([method, pattern, handler, options = {}]) => {
  const source = pattern.replace(/:(\w+)(\([^)]+\))?/g, (_, name, group) => `(?<${name}>${group ? group.slice(1, -1) : '[^/]+'})`);
  return { method, regex: new RegExp(`^${source}/?$`), handler, auth: options.auth || 'user', cors: options.cors, cashier: !!options.cashier, bodyLimit: options.bodyLimit, cache: options.cache };
});

// Token de ferramentas externas: cabeçalho Authorization: Bearer <token> (ou ?token=<token> para leads).
function checkToken(req, query, expected, name) {
  if (!expected) throw forbidden(`${name} não configurado no servidor.`);
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : String(query.token || '');
  if (token.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected))) throw unauthorized(`Token inválido (${name}).`);
}

// Catálogo lido direto pelo navegador do site: libera só as origens de STORE_ALLOWED_ORIGINS.
// "Vary: Origin" vai sempre: o catálogo fica em cache na CDN, e sem ele uma resposta guardada
// para quem não mandou Origin seria servida ao site sem a liberação (e o navegador bloquearia).
function corsHeaders(req, kind) {
  const origin = req.headers.origin;
  // App do clube: só as origens do próprio app; a sessão vai no Authorization (sem cookie).
  if (kind === 'club') {
    if (!origin || !config.club.allowedOrigins.includes(origin)) return { Vary: 'Origin' };
    return { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', Vary: 'Origin' };
  }
  const allowed = config.store.allowedOrigins;
  if (!origin || !(allowed.includes('*') || allowed.includes(origin))) return { Vary: 'Origin' };
  return { 'Access-Control-Allow-Origin': allowed.includes('*') ? '*' : origin, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', Vary: 'Origin' };
}

// Cada pedido anota o que mudou e, antes de responder, avisa as telas abertas (server/live.js).
// Leituras (GET) nunca avisam: uma tela que se recarrega não dispara outra atualização.
export function handleApi(req, res, pathname, searchParams) {
  const readOnly = !['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
  return withLive(() => handleRequest(req, res, pathname, searchParams), { readOnly });
}

async function handleRequest(req, res, pathname, searchParams) {
  let extraHeaders = {};
  try {
    // Demonstração: garante os dados de exemplo nesta instância (na Vercel cada instância começa vazia).
    if (config.demo) await (await import('./demo.js')).ensureDemoData();
    const candidates = compiled.filter(r => r.regex.test(pathname));
    if (!candidates.length) throw notFound('Rota da API não encontrada.');
    if (req.method === 'OPTIONS' && candidates.some(r => r.cors)) {
      res.writeHead(204, { ...corsHeaders(req, candidates.find(r => r.cors).cors), 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    const route = candidates.find(r => r.method === req.method);
    if (!route) throw new HttpError(405, 'Método não permitido nesta rota.');
    extraHeaders = route.cors ? corsHeaders(req, route.cors) : {};
    const params = Object.fromEntries(Object.entries(pathname.match(route.regex).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
    const query = Object.fromEntries(searchParams);
    let user = null;
    if (route.auth === 'user') user = await authenticate(req);
    if (user?.role === 'cashier' && !route.cashier) throw forbidden('O acesso do caixa é só para a janela do clube.');
    if (route.auth === 'member') user = await authenticateMember(req);
    if (route.auth === 'connector') user = authenticateConnector(req);
    if (route.auth === 'leads') checkToken(req, query, config.leadsWebhookToken, 'LEADS_WEBHOOK_TOKEN');
    if (route.auth === 'store') checkToken(req, {}, config.store.apiToken, 'STORE_API_TOKEN');
    const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readJsonBody(req, route.bodyLimit) : {};
    const result = await route.handler({ req, params, query, body, user });
    await flushLive();
    if (result?.__status) { // resposta sem corpo
      res.writeHead(result.__status, { ...extraHeaders, 'Cache-Control': 'no-store' });
      return void res.end();
    }
    if (result?.__bytes) {
      res.writeHead(200, { ...extraHeaders, 'Content-Type': result.type, 'Cache-Control': result.cache, 'X-Content-Type-Options': 'nosniff' });
      return void res.end(result.__bytes);
    }
    if (result?.__file) {
      // Imagem do catálogo: cache de 1 h no navegador/CDN do site.
      res.writeHead(200, { ...extraHeaders, 'Content-Type': result.__file.type, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      return void fs.createReadStream(result.__file.full).pipe(res);
    }
    sendJson(res, 200, result ?? { ok: true }, route.cache ? { ...extraHeaders, 'Cache-Control': route.cache } : extraHeaders);
  } catch (error) {
    await flushLive(); // um lote pode ter mudado parte antes de dar erro
    const status = error.status && error.status >= 400 && error.status < 600 ? error.status : 500;
    if (status >= 500) console.error('[api]', req.method, pathname, error);
    // Na nuvem o detalhe técnico fica só no log; no servidor da loja, mostrar ajuda a resolver.
    const message = status >= 500 ? (config.isVercel ? 'Erro interno no servidor. O detalhe foi registrado no log.' : `Erro interno: ${error.message}`) : error.message;
    // `message` é o campo que o site lê nos erros; `error` é o do portal.
    sendJson(res, status, { error: message, message, ...(error.details ? { details: error.details } : {}) }, extraHeaders);
  }
}
