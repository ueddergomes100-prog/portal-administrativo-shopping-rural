// Fila de publicação: do produto escolhido pelo dono até estar à venda em cada canal
// (site próprio, Shopee, Mercado Livre…). Cada canal tem preço, taxa e líquido próprios.
// Site próprio: "publicar" coloca o produto no catálogo que o site lê (services/store.js).
// Shopee e Mercado Livre, com a conta ligada (Ajustes › Conexões): o portal cria o anúncio e cuida de preço,
// estoque e pausa (services/markets.js; listings.<canal>.auto). Sem a ligação, a equipe anuncia no painel do
// canal e registra aqui o link.
import { getStore, C } from '../store/index.js';
import { audit } from '../audit.js';
import { badRequest, forbidden, notFound, conflict, clean } from '../http.js';
import { getProduct, invalidateProductCache, seesCost } from './products.js';
import { getChannels, getWorkflow } from './settings.js';
import { checkMediaRefs } from '../media.js';
import { looksTruncatedBlob, findBlobByPrefix } from '../files.js';
import { notify, shortList } from './push.js';
import { config } from '../config.js';
import { siteProductUrl, touchCatalog, withDeferredCatalog } from './catalog.js';
import { siteCategoryIds } from './categories.js';
import { AGENT_USER, agentEnabled, queueForAgent, hasWaitingAgent, runInBackground, pickOptions } from './listing-agent.js';
import { inBackground } from '../background.js';
import { setIntegrationState } from './integrations.js';
import { waitsForSheet } from './shopee-sheet.js';
import { REGULATED, plain } from './market-content.js';
import { MARKET_SERVICES, linkedMarkets, autoMarkets } from './markets.js';
import {
  QUEUE_STAGES, QUEUE_TRANSITIONS, PRIORITIES, availableTransitions, findTransition, roleMatches, canApprove, channelFees, marginOf, slugify,
  SITE_PETS, SITE_UNITS, SITE_TAGS, isPreparer, todayInSaoPaulo
} from '../../public/shared/domain.js';

const now = () => new Date().toISOString();
const isPricer = user => user.role === 'owner' || (user.role === 'manager' && canApprove(user));

// Preparar (texto e fotos) e colocar à venda: com "Cada um faz a sua parte" ligado, só a pessoa de
// Vendas na internet; desligado, ela, o dono ou o gerente. `what` completa a frase do aviso.
export async function requirePreparer(user, what) {
  const workflow = await getWorkflow();
  if (isPreparer(user, workflow)) return workflow;
  throw forbidden(workflow.split
    ? `Na sua loja cada um faz a sua parte: quem ${what} é a pessoa de Vendas na internet. Você aprova quando ela mandar.`
    : `Quem ${what} é a pessoa das vendas na internet, o dono ou o gerente.`);
}

// "Publicar sozinho" (Ajustes › Equipe): quem pode aprovar mandou vender, e isso já vale como aprovação.
// A marca fica no anúncio com o nome de quem mandou; devolver, pausar ou arquivar tira a marca.
async function autoStamp(user) {
  return (await getWorkflow()).autopilot && canApprove(user) ? { id: user.id, name: user.name, at: now() } : null;
}
// Quem mandou vender, se a chave continua ligada e a pessoa ainda pode aprovar. Senão, null (espera aprovação).
async function autoApprover(item) {
  if (!item.autoPublish || !(await getWorkflow()).autopilot) return null;
  const boss = await getStore().get(C.users, item.autoPublish.id);
  return boss && boss.active !== false && canApprove(boss) ? boss : null;
}

// Já escolhidos e ainda não à venda, que entram junto quando o dono liga "Publicar sozinho". Fica de fora o
// que ele devolveu para corrigir: esse espera aprovação de novo.
const returned = item => item.stage === 'preparing' && [...(item.stageHistory || [])].reverse().find(h => h.to === 'preparing')?.from?.match?.(/review|approved|published/);
const canJoin = item => !item.autoPublish && ['selected', 'preparing', 'review', 'approved'].includes(item.stage) && !returned(item);
export async function pendingForAuto(user) {
  if (user.role !== 'owner') return 0;
  return (await getStore().list(C.queue)).filter(canJoin).length;
}
export async function includePending(user) {
  const auto = await autoStamp(user);
  if (!auto || !agentEnabled()) return 0;
  const store = getStore();
  const items = (await store.list(C.queue)).filter(canJoin);
  for (const item of items) if (['review', 'approved'].includes(item.stage)) await store.update(C.queue, item.id, { autoPublish: auto });
  // Os que ainda não foram para aprovação passam pelo agente (de novo, se já tinham passado): só vai ao ar
  // sozinho o que teve a segunda conferência.
  await queueForAgent(items.filter(i => ['selected', 'preparing'].includes(i.stage)), { by: user.name, auto });
  if (items.length) {
    runInBackground();
    await audit(user, { action: 'queue.auto_pending', entity: 'queue', summary: `Mandou publicar sozinho ${items.length} anúncio(s) que já estavam pendentes` });
  }
  return items.length;
}

// O responsável pelo site só vê o que é relevante para ele (sem itens arquivados).
export async function listQueue(user, { stage, lite } = {}) {
  let items = await getStore().list(C.queue, { orderBy: 'updatedAt', direction: 'desc' });
  if (user.role === 'site') items = items.filter(i => i.stage !== 'archived');
  if (user.role === 'marketing') items = items.filter(i => !['archived', 'blocked'].includes(i.stage));
  if (stage) items = items.filter(i => i.stage === stage);
  // Sobrou anúncio na fila do agente de IA (a chamada anterior acabou o tempo): continua agora.
  if (hasWaitingAgent(items)) runInBackground();
  const [workflow, linked] = await Promise.all([getWorkflow(), linkedMarkets()]);
  const out = items.map(item => decorate(item, user, workflow, linked));
  return lite ? out.map(liteItem) : out;
}

// Tela Anúncios (cartões): só o que o cartão usa. A ficha busca o anúncio inteiro (GET /queue/:id).
// Corta mais da metade do tamanho (descrição, notas do agente, histórico).
function liteItem(item) {
  const { content, agent, stageHistory, transitions, shopee, mercadolivre, ...rest } = item;
  return {
    ...rest,
    content: { title: content?.title || '', imageRefs: (content?.imageRefs || []).slice(0, 1) },
    agent: agent ? { status: agent.status, dimsEstimated: !!agent.dimsEstimated, doubts: agent.doubts || [] } : undefined
  };
}

export async function getQueueItem(user, id) {
  const item = await getStore().get(C.queue, id);
  if (!item) throw notFound('Item da fila não encontrado.');
  const out = await decorated(item, user);
  out.mediaCheck = checkMediaRefs(item.content?.imageRefs || []);
  return out;
}

// Quem prepara e coloca à venda depende de "Cada um faz a sua parte" (settings/workflow).
async function decorated(item, user) {
  const [workflow, linked] = await Promise.all([getWorkflow(), linkedMarkets()]);
  return decorate(item, user, workflow, linked);
}

function decorate(item, user, workflow, linked = []) {
  const preparer = isPreparer(user, workflow);
  const sells = id => linked.includes(id) && preparer && ['approved', 'published'].includes(item.stage) && (item.channels || []).some(c => c.id === id);
  const auto = !!item.autoPublish && workflow.autopilot;
  const out = {
    ...item,
    transitions: availableTransitions(QUEUE_TRANSITIONS, item.stage, user, { workflow }).map(t => ({ to: t.to, label: auto && t.to === 'review' ? 'Colocar à venda' : t.label, requires: t.requires || null })),
    auto,
    can: {
      editPricing: isPricer(user) && !['archived', 'blocked'].includes(item.stage),
      // Trocar a variação (KG → saco, unidade → caixa) em qualquer etapa: quem prepara também pode.
      changeSellAs: (preparer || isPricer(user)) && item.stage !== 'archived',
      editContent: preparer && ['selected', 'preparing'].includes(item.stage),
      publish: preparer && ['approved', 'published'].includes(item.stage),
      // Conta ligada: o portal coloca à venda e atualiza lá (senão, anuncia à mão e registra o link).
      // Sem a ligação, o que foi marcado para a Shopee vai pela planilha (services/shopee-sheet.js).
      sheet: !linked.includes('shopee') && preparer && waitsForSheet(item),
      shopee: sells('shopee'),
      mercadolivre: sells('mercadolivre'),
      runAgent: agentEnabled() && (preparer || canApprove(user)) && ['selected', 'preparing'].includes(item.stage) && !['pending', 'running'].includes(item.agent?.status),
      siteUrl: config.store.publicUrl || ''
    }
  };
  // Link do produto no site: sempre com o endereço atual do site (STORE_PUBLIC_URL), não o que
  // valia no dia em que foi publicado — o endereço do site pode mudar (ex.: .vercel.app → domínio).
  const siteListing = item.listings?.site;
  if (siteListing?.status === 'done' && item.slug && config.store.publicUrl) {
    out.listings = { ...item.listings, site: { ...siteListing, url: siteProductUrl(item.slug) } };
  }
  if (!seesCost(user)) {
    // Custo e margem são só de dono/gerente.
    out.productSnapshot = { ...item.productSnapshot, cost: undefined };
    out.channels = (item.channels || []).map(({ margin, promoMargin, ...rest }) => rest);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Preço por canal. Entrada: channels: [{ id, price, promoPrice? }], promoStart, promoEnd.
// Guarda junto a taxa e o líquido calculados com a tabela vigente (histórico do que foi decidido).
// ---------------------------------------------------------------------------
async function readChannels(input, product) {
  const config = await getChannels();
  const raw = Array.isArray(input.channels) ? input.channels : [];
  if (!raw.length) throw badRequest('Escolha pelo menos um lugar para vender.');
  const promoStart = clean.date(input.promoStart, { label: 'Início da promoção' });
  const promoEnd = clean.date(input.promoEnd, { label: 'Fim da promoção' });
  const seen = new Set();
  const channels = raw.map(entry => {
    const channel = config.find(c => c.id === entry.id && c.active !== false);
    if (!channel) throw badRequest(`Lugar de venda não encontrado (${entry.id}). Confira em Taxas de venda.`);
    if (seen.has(channel.id)) throw badRequest(`${channel.name} aparece duas vezes.`);
    seen.add(channel.id);
    const price = clean.money(entry.price ?? product.basePrice, { required: true, label: `Preço em ${channel.name}` });
    const promoPrice = clean.money(entry.promoPrice, { label: `Preço da promoção em ${channel.name}` });
    if (promoPrice !== null && !(promoPrice < price)) throw badRequest(`${channel.name}: o preço da promoção precisa ser menor que o preço normal (R$ ${price.toFixed(2).replace('.', ',')}).`);
    const fees = channelFees(price, channel);
    const promoFees = promoPrice !== null ? channelFees(promoPrice, channel) : null;
    return {
      id: channel.id, name: channel.name, integration: channel.integration || null,
      price, promoPrice,
      feeRule: { percent: channel.percent, fixed: channel.fixed, fixedBelow: channel.fixedBelow ?? null },
      fee: fees.fee, net: fees.net,
      promoFee: promoFees?.fee ?? null, promoNet: promoFees?.net ?? null,
      margin: marginOf(fees, product.cost), promoMargin: promoFees ? marginOf(promoFees, product.cost) : null
    };
  });
  const hasPromo = channels.some(c => c.promoPrice !== null);
  if (hasPromo) {
    if (!promoStart || !promoEnd) throw badRequest('Preencha quando a promoção começa e quando termina.');
    if (promoEnd < promoStart) throw badRequest('A promoção precisa terminar depois de começar. Confira as datas.');
  }
  return { channels, promoStart: hasPromo ? promoStart : '', promoEnd: hasPromo ? promoEnd : '' };
}

// Mantém a situação de publicação dos canais que continuam escolhidos.
function mergeListings(previous = {}, channels) {
  const listings = {};
  for (const c of channels) listings[c.id] = previous[c.id] || { status: 'idle', externalId: '', url: '', publishedAt: null };
  return listings;
}

// Forma de venda: a unidade do UniPlus ou uma embalagem dele (ex.: caixa com 3). Vendendo a caixa,
// o preço sugerido e o custo são os da caixa e o estoque vira "quantas caixas dá para montar".
// `packageId` vazio = unidade.
function packageOf(product, packageId) {
  if (packageId === undefined || packageId === null || packageId === '') return null;
  const pack = (product.packages || []).find(p => String(p.id || p.unit) === String(packageId));
  if (!pack) throw badRequest('Essa forma de venda não existe mais no sistema da loja. Atualize a página e escolha de novo.');
  return pack;
}
const sellAsOf = pack => (pack ? { id: String(pack.id || pack.unit), unit: pack.unit, description: pack.description || pack.unit, factor: Number(pack.factor) || 1, ...(pack.barcode ? { barcode: String(pack.barcode) } : {}) } : null);
function sellingNumbers(product, sellAs) {
  if (!sellAs) return { basePrice: product.basePrice, cost: product.cost ?? null, stock: product.stock };
  const pack = (product.packages || []).find(p => String(p.id || p.unit) === sellAs.id);
  return {
    basePrice: pack?.price ?? product.basePrice * sellAs.factor,
    cost: pack?.cost ?? (product.cost != null ? product.cost * sellAs.factor : null),
    stock: Math.max(0, Math.floor((product.stock || 0) / sellAs.factor))
  };
}

// Dono (ou gerente aprovador) escolhe o produto, os canais e o preço em cada um.
// `silent`: os lotes (vários de uma vez) mandam um aviso só no fim, em vez de um por produto.
export async function selectProduct(user, input, { silent = false } = {}) {
  if (!isPricer(user)) throw forbidden('Só o dono (ou o gerente que pode aprovar) escolhe o que vender e por quanto.');
  const product = await getProduct(clean.text(input.productId, { required: true, label: 'Produto' }));
  const store = getStore();
  const active = await store.list(C.queue, { where: [['productId', '==', product.id]] });
  if (active.some(i => i.stage !== 'archived')) throw conflict('Este produto já está em Anúncios. Abra ele por lá.');

  const sellAs = sellAsOf(packageOf(product, input.packageId));
  const selling = { ...product, ...sellingNumbers(product, sellAs) };
  const pricing = await readChannels(input, selling);
  const item = {
    productId: product.id,
    productSnapshot: { sku: product.sku, name: product.name, category: product.category, basePrice: selling.basePrice, stock: selling.stock, cost: selling.cost ?? null, unit: product.unit || '', barcode: product.barcode || '' },
    sellAs,
    stage: 'selected',
    ...pricing,
    listings: mergeListings({}, pricing.channels),
    priority: clean.oneOf(input.priority, PRIORITIES, { label: 'Prioridade', fallback: 'Normal' }),
    notes: clean.text(input.notes, { max: 2000, label: 'Observação' }),
    campaignId: clean.text(input.campaignId, { max: 120 }),
    content: {
      title: product.name, description: '', seoTitle: '', seoDescription: '', category: product.category, imageRefs: [], siteNotes: '',
      // Campos que o site próprio exibe (ver docs/SITE.md).
      brand: '', pet: '', siteCategory: '', measureValue: null, measureUnit: 'un', weightKg: null,
      heightCm: null, widthCm: null, lengthCm: null, tag: '', short: '', specs: []
    },
    requestedBy: { id: user.id, name: user.name },
    createdAt: now(), updatedAt: now(), updatedBy: user.id
  };
  const saved = await store.create(C.queue, item);
  invalidateProductCache();
  await audit(user, {
    action: 'queue.select', entity: 'queue', entityId: saved.id,
    summary: `Escolheu ${product.name} para ${pricing.channels.map(c => c.name).join(', ')}`, after: item
  });
  if (silent) return decorated(saved, user);
  // Com o agente de IA ligado, ele prepara e a pessoa de Vendas na internet é avisada quando ficar pronto.
  if (await queueForAgent([saved], { by: user.name, auto: await autoStamp(user) })) return decorated((await store.get(C.queue, saved.id)) || saved, user);
  await notifyToPrepare(user, [saved]);
  return decorated(saved, user);
}

// Botão "Preparar com IA" / "Tentar de novo" na ficha do anúncio.
export async function requestAgent(user, id) {
  const store = getStore();
  const item = await store.get(C.queue, id);
  if (!item) throw notFound('Item da fila não encontrado.');
  if (!agentEnabled()) throw badRequest('O agente de IA ainda não está ligado. Falta a chave ANTHROPIC_API_KEY na Vercel.');
  const workflow = await getWorkflow();
  if (!isPreparer(user, workflow) && !canApprove(user)) throw forbidden('Quem pede para o agente preparar é a pessoa de Vendas na internet, o dono ou o gerente.');
  if (!['selected', 'preparing'].includes(item.stage)) throw badRequest('O agente só prepara anúncios nas etapas "Escolhido" ou "Preparando".');
  if (['pending', 'running'].includes(item.agent?.status)) throw conflict('O agente já está preparando este anúncio.');
  await queueForAgent([item], { by: user.name, auto: await autoStamp(user) });
  await audit(user, { action: 'queue.agent', entity: 'queue', entityId: id, summary: `Pediu para o agente de IA preparar ${item.productSnapshot.name}` });
  return decorated(await store.get(C.queue, id), user);
}

// ---------------------------------------------------------------------------
// Avisos no celular de cada passo (server/services/push.js). Só para quem precisa agir; nunca para
// quem fez a ação. Ao tocar no aviso abre a ficha do anúncio (ou a lista, quando são vários).
// ---------------------------------------------------------------------------
const itemUrl = item => `/#/fila/${item.id}`;
const nameOf = item => item.productSnapshot?.name || 'Produto';

// Pedido: o dono mandou preparar → Vendas na internet.
async function notifyToPrepare(user, items) {
  if (!items.length) return;
  const one = items.length === 1;
  await notify({
    to: { roles: ['site'] }, exclude: user.id,
    title: one ? 'Novo produto para preparar' : `${items.length} produtos para preparar`,
    body: `${one ? nameOf(items[0]) : shortList(items.map(nameOf))}. ${user.name} pediu as fotos e o texto.`,
    url: one ? itemUrl(items[0]) : '/#/fila', tag: one ? `fila-${items[0].id}` : 'fila-preparar'
  });
}

// Preparado: foi mandado para aprovação → dono e gerente que aprova.
async function notifyToApprove(user, items) {
  if (!items.length) return;
  const one = items.length === 1;
  await notify({
    to: { approvers: true }, exclude: user.id,
    title: one ? 'Anúncio esperando sua aprovação' : `${items.length} anúncios esperando sua aprovação`,
    body: `${one ? nameOf(items[0]) : shortList(items.map(nameOf))}: fotos e texto prontos (${user.name}).`,
    url: one ? itemUrl(items[0]) : '/#/fila', tag: one ? `fila-${items[0].id}` : 'fila-aprovar'
  });
}

// Mudança de etapa feita pela ficha: aprovado, correção pedida.
async function notifyStage(user, before, after, note) {
  if (after.stage === 'review') return notifyToApprove(user, [after]);
  if (before.stage === 'review' && ['approved', 'published'].includes(after.stage)) {
    // O site entra sozinho na aprovação; o que sobra para a equipe são os marketplaces.
    const onSite = (after.channels || []).some(c => c.integration === 'site' && after.listings?.[c.id]?.status === 'done');
    const others = (after.channels || []).filter(c => c.integration !== 'site' && after.listings?.[c.id]?.status !== 'done').map(c => c.name);
    const body = onSite
      ? `${nameOf(after)}: ${user.name} aprovou e já está no site.${others.length ? ` Falta anunciar em ${others.join(' e ')}.` : ''}`
      : `${nameOf(after)}: ${user.name} aprovou. Pode colocar à venda.`;
    return notify({
      to: { roles: ['site'] }, exclude: user.id,
      title: onSite ? 'Aprovado e no site' : 'Anúncio aprovado', body,
      url: itemUrl(after), tag: `fila-${after.id}`
    });
  }
  if (after.stage === 'preparing' && ['review', 'approved', 'published'].includes(before.stage)) {
    return notify({
      to: { roles: ['site'] }, exclude: user.id,
      title: 'Correção pedida', body: `${nameOf(after)}: ${note || 'veja o motivo na ficha.'}`,
      url: itemUrl(after), tag: `fila-${after.id}`
    });
  }
}

// À venda em todos os lugares → quem pediu (normalmente o dono).
async function notifyOnSale(user, item) {
  const requester = item.requestedBy?.id;
  if (!requester) return;
  await notify({
    to: { userIds: [requester] }, exclude: user.id,
    title: 'Produto à venda', body: `${nameOf(item)} já está à venda em todos os lugares escolhidos.`,
    url: itemUrl(item), tag: `fila-${item.id}`
  });
}

export async function updatePricing(user, id, input) {
  const store = getStore();
  const item = await store.get(C.queue, id);
  if (!item) throw notFound('Item da fila não encontrado.');
  if (!isPricer(user)) throw forbidden('Só o dono (ou o gerente que pode aprovar) muda o preço.');
  return repriceItem(user, item, input);
}

// Troca preços/promoção de um anúncio (taxas, lucro, "atualizar anúncio" nos marketplaces e catálogo
// do site). Sem checar permissão: quem chama já checou (updatePricing, promoções aprovadas).
// `extra`: campos a mais gravados junto (ex.: a promoção que mudou o preço).
export async function repriceItem(user, item, input, extra = {}) {
  const store = getStore();
  const id = item.id;
  const product = await getProduct(item.productId);
  const sellAs = input.packageId !== undefined ? sellAsOf(packageOf(product, input.packageId)) : (item.sellAs || null);
  const selling = { ...product, ...sellingNumbers(product, sellAs) };
  const pricing = await readChannels({ ...item, ...input }, selling);
  // Site próprio lê o preço novo na hora. Marketplaces já anunciados ficam marcados
  // "atualizar anúncio" até a pessoa corrigir no painel e confirmar.
  const listings = mergeListings(item.listings, pricing.channels);
  for (const channel of pricing.channels) {
    const old = (item.channels || []).find(c => c.id === channel.id);
    // Datas só contam para o canal que tem (ou tinha) preço de promoção.
    const datesChanged = item.promoStart !== pricing.promoStart || item.promoEnd !== pricing.promoEnd;
    const changed = old && (old.price !== channel.price || old.promoPrice !== channel.promoPrice || (datesChanged && (old.promoPrice != null || channel.promoPrice != null)));
    if (!changed || channel.integration || listings[channel.id]?.status !== 'done') continue;
    // Com a conta ligada o preço normal vai sozinho; só a promoção ainda é cadastrada lá à mão.
    const promoChanged = old.promoPrice !== channel.promoPrice || (datesChanged && (old.promoPrice != null || channel.promoPrice != null));
    if (listings[channel.id].auto && !promoChanged) continue;
    listings[channel.id] = { ...listings[channel.id], needsUpdate: true };
  }
  const patch = {
    ...pricing,
    listings,
    productSnapshot: { ...item.productSnapshot, basePrice: selling.basePrice, stock: selling.stock, cost: selling.cost ?? null, unit: product.unit || '', barcode: product.barcode || '' },
    sellAs,
    priority: clean.oneOf(input.priority ?? item.priority, PRIORITIES, { label: 'Prioridade' }),
    notes: clean.text(input.notes ?? item.notes, { max: 2000, label: 'Observação' }),
    campaignId: clean.text(input.campaignId ?? item.campaignId, { max: 120 }),
    ...extra,
    updatedAt: now(), updatedBy: user.id
  };
  let saved = await store.update(C.queue, id, patch);
  saved = await settleStage(store, saved, user);
  invalidateProductCache();
  await touchCatalog(item, saved);
  for (const { sync } of Object.values(MARKET_SERVICES)) {
    if (sync.isAuto(saved)) await sync.trackItem(saved, product);
    else if (sync.isAuto(item)) await sync.hideItem(id); // saiu dos lugares de venda
    else continue;
    sync.pushInBackground();
  }
  await audit(user, { action: 'queue.pricing', entity: 'queue', entityId: id, summary: `Atualizou canais e preços de ${item.productSnapshot.name}`, before: item, after: saved });
  return decorated(saved, user);
}

// "Vende como" errado (ex.: o dono escolheu KG e era o saco de 20 kg): quem prepara troca a variação,
// em qualquer etapa. O preço de cada lugar vira o preço da loja da nova variação (o do KG não serve
// para o saco). Já à venda: o site muda na hora e os marketplaces ficam "atualizar anúncio".
// Em promoção não troca (o preço da promoção era da variação antiga). O dono é sempre avisado.
export async function changeSellAs(user, id, input = {}, { silent = false } = {}) {
  const store = getStore();
  const item = await store.get(C.queue, id);
  if (!item) throw notFound('Item da fila não encontrado.');
  const workflow = await getWorkflow();
  if (!isPricer(user) && !isPreparer(user, workflow)) throw forbidden('Quem troca a variação é quem prepara o anúncio, o dono ou o gerente.');
  if (item.stage === 'archived') throw badRequest('Este anúncio está guardado. Traga de volta antes de trocar a variação.');
  const today = todayInSaoPaulo();
  if (item.promotion && (item.promotion.end || '') >= today) throw badRequest(`Este produto está na promoção "${item.promotion.name}" até ${item.promotion.end.split('-').reverse().join('/')}. Tire da promoção antes de trocar a variação.`);
  if ((item.channels || []).some(c => c.promoPrice != null) && (item.promoEnd || '9999-12-31') >= today) throw badRequest('Este anúncio tem preço de promoção. Tire a promoção (em "Mudar onde vender, preços e prioridade") antes de trocar a variação.');
  const product = await getProduct(item.productId);
  const packageId = String(input.packageId ?? '');
  const pack = packageOf(product, packageId);
  if (packageId && !pack) throw badRequest('Essa variação não existe mais no UniPlus. Atualize a página.');
  const sellAs = sellAsOf(pack);
  if ((sellAs?.id || '') === (item.sellAs?.id || '')) return decorated(item, user);
  const base = sellingNumbers(product, sellAs).basePrice;
  const channels = (item.channels || []).map(c => ({ id: c.id, price: base }));
  const saved = await repriceItem(user, item, { packageId, channels, promoStart: '', promoEnd: '' });
  const label = sellAs ? `${sellAs.description} (${sellAs.factor} ${product.unit || 'un'})` : `Unidade (${product.unit || 'un'})`;
  const money = n => 'R$ ' + Number(n).toFixed(2).replace('.', ',');
  await audit(user, { action: 'queue.sell_as', entity: 'queue', entityId: id, summary: `Trocou ${item.productSnapshot.name} para vender como ${label} (${money(base)})` });
  if (silent) return saved;
  await notify({
    to: { approvers: true }, exclude: user.id,
    title: 'Variação trocada',
    body: ['approved', 'published'].includes(item.stage)
      ? `${nameOf(item)}: ${user.name} trocou para ${label}. Já está à venda: o site passou a ${money(base)}; confira os preços de cada lugar.`
      : `${nameOf(item)}: ${user.name} trocou para ${label}, ${money(base)} na loja. Confira o preço de cada lugar ao aprovar.`,
    url: itemUrl(item), tag: `fila-${item.id}`
  });
  return saved;
}

// ---------------------------------------------------------------------------
// Vários de uma vez (tela Anúncios, "Marcar vários")
// ---------------------------------------------------------------------------
const BULK_IDS_MAX = 150;
function readIds(value) {
  const ids = [...new Set((Array.isArray(value) ? value : []).map(id => String(id ?? '').trim()).filter(Boolean))];
  if (!ids.length) throw badRequest('Marque pelo menos um anúncio.');
  if (ids.length > BULK_IDS_MAX) throw badRequest(`Marque no máximo ${BULK_IDS_MAX} anúncios de cada vez.`);
  return ids;
}

// As variações de cada anúncio marcado, para trocar todas numa lista só.
export async function variationsFor(user, input = {}) {
  const ids = readIds(input.ids);
  const store = getStore();
  const today = todayInSaoPaulo();
  const rows = [];
  let without = 0;
  // Lê todos ao mesmo tempo (um por um demorava ~10 s com 60 anúncios).
  const loaded = await Promise.all(ids.map(async id => {
    const item = await store.get(C.queue, id);
    return item ? { id, item, product: await getProduct(item.productId).catch(() => null) } : null;
  }));
  for (const entry of loaded) {
    if (!entry) continue;
    const { id, item, product } = entry;
    if (!product?.packages?.length) { without++; continue; }
    let blocked = '';
    if (item.stage === 'archived') blocked = 'Guardado';
    else if (item.promotion && (item.promotion.end || '') >= today) blocked = `Na promoção "${item.promotion.name}"`;
    else if ((item.channels || []).some(c => c.promoPrice != null) && (item.promoEnd || '9999-12-31') >= today) blocked = 'Tem preço de promoção';
    rows.push({
      id, name: item.productSnapshot?.name || 'Produto', stage: item.stage, current: item.sellAs?.id || '', blocked,
      options: [
        { value: '', label: `Unidade (${product.unit || 'un'})`, price: product.basePrice },
        ...product.packages.map(p => ({ value: String(p.id || p.unit), label: `${p.description || p.unit} com ${p.factor} ${product.unit || 'un'}`, price: p.price ?? product.basePrice * p.factor }))
      ]
    });
  }
  return { rows, without };
}

// Troca a variação de vários; com "prepare", manda os que estão em preparo para o agente de IA.
// Um aviso só para o dono no fim.
export async function bulkSellAs(user, input = {}) {
  const changes = (Array.isArray(input.changes) ? input.changes : []).slice(0, BULK_IDS_MAX);
  const results = [];
  const changed = [];
  for (const change of changes) {
    const id = String(change?.id ?? '');
    try {
      const before = await getStore().get(C.queue, id);
      const saved = await changeSellAs(user, id, { packageId: change.packageId ?? '' }, { silent: true });
      if ((before?.sellAs?.id || '') !== (saved.sellAs?.id || '')) changed.push(saved);
      results.push({ id, ok: true, name: saved.productSnapshot.name, sellAs: saved.sellAs?.description || 'Unidade' });
    } catch (error) {
      results.push({ id, ok: false, error: error.message });
    }
  }
  if (changed.length) {
    const live = changed.filter(i => ['approved', 'published'].includes(i.stage)).length;
    await notify({
      to: { approvers: true }, exclude: user.id,
      title: changed.length === 1 ? 'Variação trocada' : `${changed.length} variações trocadas`,
      body: `${user.name} trocou: ${shortList(changed.map(nameOf))}.${live ? ' Os que já estão à venda passaram ao preço novo no site.' : ''} Confira os preços.`,
      url: '/#/fila', tag: 'fila-variacoes'
    });
  }
  // Preparar com IA: todos os marcados (`ids`), não só os que trocaram de variação. Quem a IA já
  // preparou só volta para ela se a variação mudou (o peso e as medidas mudam com a embalagem).
  let agent = null;
  if (input.prepare === true && agentEnabled()) {
    const changedIds = new Set(changed.map(i => i.id));
    const ids = [...new Set([...(Array.isArray(input.ids) ? input.ids : []), ...changes.map(c => c?.id)].map(id => String(id ?? '')).filter(Boolean))].slice(0, BULK_IDS_MAX);
    if (ids.length) agent = await bulkAgent(user, { ids }, { quiet: true, keepDone: changedIds });
  }
  return { results, agent };
}

// "Preparar com IA" de vários: só os que estão em Escolhido/Preparando e ainda não estão com o agente.
export async function bulkAgent(user, input = {}, { quiet = false, keepDone = null } = {}) {
  if (!agentEnabled()) throw badRequest('O agente de IA ainda não está ligado. Falta a chave ANTHROPIC_API_KEY na Vercel.');
  const workflow = await getWorkflow();
  if (!isPreparer(user, workflow) && !canApprove(user)) throw forbidden('Quem pede para o agente preparar é a pessoa de Vendas na internet, o dono ou o gerente.');
  const ids = readIds(input.ids);
  const store = getStore();
  const queued = [];
  const skipped = [];
  for (const id of ids) {
    const item = await store.get(C.queue, id);
    if (!item) continue;
    if (!['selected', 'preparing'].includes(item.stage)) { if (!quiet) skipped.push({ id, name: nameOf(item), reason: 'já passou da etapa de preparo' }); continue; }
    if (['pending', 'running'].includes(item.agent?.status)) { skipped.push({ id, name: nameOf(item), reason: 'o agente já está preparando' }); continue; }
    if (keepDone && item.agent?.status === 'done' && !keepDone.has(id)) { skipped.push({ id, name: nameOf(item), reason: 'a IA já preparou' }); continue; }
    queued.push(item);
  }
  if (queued.length) {
    await queueForAgent(queued, { by: user.name, auto: await autoStamp(user) });
    await audit(user, { action: 'queue.agent_bulk', entity: 'queue', summary: `Pediu para o agente de IA preparar ${queued.length} anúncio(s): ${shortList(queued.map(nameOf))}` });
  }
  return { queued: queued.length, skipped };
}

// Conferir vários de uma vez (fotos, título, preço e o que falta), para mandar para aprovação ou
// aprovar sem abrir um por um. Lê todos ao mesmo tempo.
export async function reviewList(user, input = {}) {
  const ids = readIds(input.ids);
  const store = getStore();
  const workflow = await getWorkflow();
  const items = (await Promise.all(ids.map(id => store.get(C.queue, id)))).filter(Boolean);
  return {
    rows: items.map(item => {
      const hasSite = (item.channels || []).some(c => c.integration === 'site');
      const d = decorate(item, user, workflow);
      return {
        id: item.id, name: nameOf(item), stage: item.stage,
        title: item.content?.title || '', imageRefs: item.content?.imageRefs || [],
        price: item.channels?.[0]?.price ?? null, sellAs: item.sellAs?.description || '',
        agent: item.agent ? { status: item.agent.status, notes: item.agent.notes || '', dimsEstimated: !!item.agent.dimsEstimated, error: item.agent.error || '' } : null,
        missing: [...contentProblems(item), ...(hasSite ? siteProblems(item) : [])],
        canEdit: d.can.editContent,
        canAgent: d.can.runAgent,
        canSend: isPreparer(user, workflow) && ['selected', 'preparing'].includes(item.stage),
        canApprove: canApprove(user) && item.stage === 'review'
      };
    })
  };
}

// Salva o que foi mexido na conferência (título, fotos tiradas) e manda os marcados para aprovação.
// Um com problema não para os outros. Um aviso só no fim para quem aprova.
export async function bulkSendForApproval(user, input = {}) {
  await requirePreparer(user, 'prepara e manda para aprovação');
  const entries = (Array.isArray(input.items) ? input.items : []).slice(0, BULK_IDS_MAX);
  if (!entries.length) throw badRequest('Marque pelo menos um anúncio.');
  const store = getStore();
  const results = [];
  const sent = [];
  await withDeferredCatalog(async () => {
    for (const entry of entries) {
      const id = String(entry?.id ?? '');
      let name = 'Anúncio';
      try {
        let item = await store.get(C.queue, id);
        if (!item) throw notFound('Anúncio não encontrado.');
        name = nameOf(item);
        const edits = {};
        if (typeof entry.title === 'string') edits.title = entry.title;
        if (Array.isArray(entry.imageRefs)) edits.imageRefs = entry.imageRefs;
        if (Object.keys(edits).length && ['selected', 'preparing'].includes(item.stage)) item = await updateContent(user, id, edits);
        if (entry.send === true) {
          if (item.stage === 'selected') item = await transitionQueue(user, id, { to: 'preparing' }, { silent: true });
          item = await transitionQueue(user, id, { to: 'review' }, { silent: true });
          sent.push(item);
        }
        results.push({ id, ok: true, name, stage: item.stage });
      } catch (error) {
        results.push({ id, ok: false, name, error: error.message });
      }
    }
  });
  await notifyToApprove(user, sent.filter(i => i.stage === 'review'));
  return { results };
}

// Aprovar vários: cada um entra no site na hora (como na ficha). Um aviso só no fim.
export async function bulkApprove(user, input = {}) {
  if (!canApprove(user)) throw forbidden('Quem aprova é o dono ou o gerente que pode aprovar.');
  const ids = readIds(input.ids);
  const store = getStore();
  const takenSlugs = new Set((await store.list(C.queue)).filter(i => i.slug).map(i => i.slug));
  const results = [];
  const approved = [];
  await withDeferredCatalog(async () => {
    for (const id of ids) {
      let name = 'Anúncio';
      try {
        const item = await store.get(C.queue, id);
        if (!item) continue;
        name = nameOf(item);
        if (item.stage !== 'review') { results.push({ id, ok: false, name, error: 'não está esperando aprovação' }); continue; }
        const saved = await transitionQueue(user, id, { to: 'approved' }, { silent: true, takenSlugs });
        approved.push(saved);
        results.push({ id, ok: true, name, stage: saved.stage, onSite: saved.listings?.site?.status === 'done' });
      } catch (error) {
        results.push({ id, ok: false, name, error: error.message });
      }
    }
  });
  if (approved.length) {
    const onSite = approved.filter(i => i.listings?.site?.status === 'done').length;
    await notify({
      to: { roles: ['site'] }, exclude: user.id,
      title: approved.length === 1 ? 'Aprovado' : `${approved.length} anúncios aprovados`,
      body: `${user.name} aprovou: ${shortList(approved.map(nameOf))}.${onSite ? ` ${onSite} já estão no site.` : ''}`,
      url: '/#/fila', tag: 'fila-aprovados'
    });
  }
  return { results };
}

// Conserta fotos com o endereço cortado (até 14/12/2026 o portal cortava o endereço em 120 letras):
// acha na nuvem o arquivo que começa com o pedaço guardado e completa. Não mexe em mais nada.
export async function repairPhotoRefs(user) {
  if (!['owner', 'manager', 'site'].includes(user.role)) throw forbidden('Quem conserta as fotos é o dono, o gerente ou Vendas na internet.');
  const store = getStore();
  let fixed = 0;
  const missing = [];
  const items = (await store.list(C.queue)).filter(i => (i.content?.imageRefs || []).some(looksTruncatedBlob));
  for (const item of items) {
    const refs = [];
    let changed = false;
    for (const ref of item.content.imageRefs) {
      if (!looksTruncatedBlob(ref)) { refs.push(ref); continue; }
      const full = await findBlobByPrefix(ref).catch(() => null);
      if (full) { refs.push(full); changed = true; fixed++; } else { refs.push(ref); missing.push(nameOf(item)); }
    }
    if (!changed) continue;
    const saved = await store.update(C.queue, item.id, { content: { ...item.content, imageRefs: refs }, updatedAt: now() });
    await touchCatalog(item, saved);
  }
  if (fixed) await audit(user, { action: 'queue.repair_photos', entity: 'queue', summary: `Consertou ${fixed} foto(s) com endereço cortado` });
  return { items: items.length, fixed, missing: [...new Set(missing)] };
}

// Conteúdo do anúncio (responsável pelo site). Vale para todos os canais.
export async function updateContent(user, id, input) {
  const store = getStore();
  const item = await store.get(C.queue, id);
  if (!item) throw notFound('Item da fila não encontrado.');
  await requirePreparer(user, 'prepara o texto e as fotos');
  if (!['selected', 'preparing'].includes(item.stage)) throw badRequest('O texto e as fotos só podem ser mudados nas etapas "Escolhido" ou "Preparando".');
  const imageRefs = clean.fileRefs(input.imageRefs ?? item.content.imageRefs, { label: 'Imagens', max: 10 });
  const content = {
    title: clean.text(input.title ?? item.content.title, { max: 160, label: 'Título' }),
    description: clean.text(input.description ?? item.content.description, { max: 20000, label: 'Descrição' }),
    seoTitle: clean.text(input.seoTitle ?? item.content.seoTitle, { max: 70, label: 'Título para o Google' }),
    seoDescription: clean.text(input.seoDescription ?? item.content.seoDescription, { max: 320, label: 'Descrição para o Google' }),
    category: clean.text(input.category ?? item.content.category, { max: 120, label: 'Categoria' }),
    imageRefs,
    siteNotes: clean.text(input.siteNotes ?? item.content.siteNotes, { max: 2000, label: 'Observações' }),
    ...readSiteFields(input, item.content, await siteCategoryIds())
  };
  const patch = { content, updatedAt: now(), updatedBy: user.id };
  // A pessoa corrigiu as medidas que o agente de IA estimou: o aviso "estimadas" sai.
  const dimKeys = ['heightCm', 'widthCm', 'lengthCm', 'weightKg'];
  if (item.agent?.dimsEstimated && user.id !== 'agente-ia' && dimKeys.some(k => (content[k] ?? null) !== (item.content?.[k] ?? null))) {
    patch.agent = { ...item.agent, dimsEstimated: false, dimsCheckedBy: user.name, dimsCheckedAt: now() };
  }
  if (item.stage === 'selected') patch.stage = 'preparing';
  const saved = await store.update(C.queue, id, patch);
  await touchCatalog(item, saved);
  await audit(user, { action: 'queue.content', entity: 'queue', entityId: id, summary: `Atualizou conteúdo de ${item.productSnapshot.name}`, before: item, after: saved });
  return decorated(saved, user);
}

// "Rótulo: valor" por linha (ou lista de objetos) -> [{ label, value }].
function readSpecs(value) {
  const rows = Array.isArray(value) ? value : String(value ?? '').split('\n');
  return rows.map(row => {
    if (row && typeof row === 'object') return { label: String(row.label ?? '').trim(), value: String(row.value ?? '').trim() };
    const [label, ...rest] = String(row).split(':');
    return { label: label.trim(), value: rest.join(':').trim() };
  }).filter(s => s.label && s.value).slice(0, 20).map(s => ({ label: s.label.slice(0, 60), value: s.value.slice(0, 160) }));
}

const optionalNumber = (value, label) => {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 100000) throw badRequest(`${label} precisa ser um número maior que zero.`);
  return Math.round(n * 1000) / 1000;
};

function readSiteFields(input, current = {}, categoryIds = []) {
  const pick = key => (input[key] !== undefined ? input[key] : current[key]);
  return {
    brand: clean.text(pick('brand'), { max: 80, label: 'Marca' }),
    pet: clean.oneOf(pick('pet') || '', ['', ...Object.keys(SITE_PETS)], { label: 'Pet' }),
    siteCategory: clean.oneOf(pick('siteCategory') || '', ['', ...categoryIds], { label: 'Categoria do site' }),
    measureValue: optionalNumber(pick('measureValue'), 'Medida'),
    measureUnit: clean.oneOf(pick('measureUnit') || 'un', Object.keys(SITE_UNITS), { label: 'Unidade da medida' }),
    weightKg: optionalNumber(pick('weightKg'), 'Peso para frete'),
    // Medidas da embalagem (cm), para o frete dos Correios e Jadlog. Em branco: caixa padrão pelo peso.
    heightCm: optionalNumber(pick('heightCm'), 'Altura da embalagem'),
    widthCm: optionalNumber(pick('widthCm'), 'Largura da embalagem'),
    lengthCm: optionalNumber(pick('lengthCm'), 'Comprimento da embalagem'),
    tag: clean.oneOf(pick('tag') || '', SITE_TAGS, { label: 'Selo' }),
    short: clean.text(pick('short'), { max: 160, label: 'Resumo' }),
    specs: readSpecs(pick('specs'))
  };
}

// O que o site precisa para exibir o produto (além de título, descrição e foto).
function siteProblems(item) {
  const c = item.content || {};
  const missing = [];
  if (!c.brand) missing.push('marca');
  if (!c.siteCategory) missing.push('categoria do site');
  if (!c.pet) missing.push('pet (cão, gato ou ambos)');
  if (!c.measureValue) missing.push('medida (ex.: 15 kg, 1 un)');
  if (!c.short) missing.push('resumo curto');
  if (c.measureUnit !== 'kg' && !c.weightKg) missing.push('peso para frete');
  return missing;
}

function contentProblems(item) {
  const missing = [];
  if (!item.content?.title) missing.push('nome do produto no anúncio');
  if (!item.content?.description || item.content.description.length < 30) missing.push('descrição (pelo menos 30 letras)');
  if (!item.content?.imageRefs?.length) missing.push('pelo menos uma foto');
  return missing;
}

export async function transitionQueue(user, id, { to, note }, { silent = false, takenSlugs = null } = {}) {
  const store = getStore();
  const item = await store.get(C.queue, id);
  if (!item) throw notFound('Item da fila não encontrado.');
  if (!QUEUE_STAGES[to]) throw badRequest('Etapa não encontrada. Atualize a página e tente de novo.');
  if (to === 'published') throw badRequest('O produto fica "À venda" sozinho quando estiver à venda em todos os lugares escolhidos.');
  const transition = findTransition(QUEUE_TRANSITIONS, item.stage, to);
  if (!transition) throw badRequest(`Não dá para passar de "${QUEUE_STAGES[item.stage].label}" para "${QUEUE_STAGES[to].label}". Atualize a página e tente de novo.`);
  if (transition.who.includes('preparer')) await requirePreparer(user, 'prepara e manda para aprovação');
  else if (!roleMatches(user, transition.who)) throw forbidden('Sua função não permite fazer esta mudança. Peça ao dono ou ao gerente.');
  const cleanNote = clean.text(note, { max: 2000, label: 'Observação' });
  if (transition.requires === 'note' && !cleanNote) throw badRequest('Escreva o motivo para a equipe entender o que fazer.');
  if (transition.requires === 'content') {
    // Com o canal Site próprio, os dados que o site exibe já são cobrados aqui.
    const hasSite = (item.channels || []).some(c => c.integration === 'site');
    const missing = [...contentProblems(item), ...(hasSite ? siteProblems(item) : [])];
    if (missing.length) throw badRequest('Antes de mandar para aprovação, preencha: ' + missing.join(', ') + '.');
  }
  const history = [...(item.stageHistory || []), { from: item.stage, to, at: now(), by: user.name, note: cleanNote }].slice(-50);
  const patch = { stage: to, stageHistory: history, updatedAt: now(), updatedBy: user.id };
  if (to === 'approved') patch.approvedBy = { id: user.id, name: user.name, at: now() };
  // Devolvido, pausado ou arquivado: volta ao caminho com aprovação até alguém mandar vender de novo.
  if (item.autoPublish && (['blocked', 'archived'].includes(to) || (to === 'preparing' && item.stage !== 'selected'))) patch.autoPublish = null;
  // Bloquear ou arquivar tira o produto do site na hora e pausa onde o portal cuida do anúncio (se não
  // responderem, ele continua tentando). No que foi anunciado à mão, a equipe pausa no painel.
  if (['blocked', 'archived'].includes(to)) {
    const off = { status: 'idle', externalId: '', url: '', publishedAt: null, removedAt: now(), removedBy: user.name };
    const gone = { ...(item.listings?.site?.status === 'done' ? { site: off } : {}), ...Object.fromEntries(autoMarkets(item).map(m => [m.id, off])) };
    if (Object.keys(gone).length) patch.listings = { ...item.listings, ...gone };
    for (const { sync } of autoMarkets(item)) { await sync.hideItem(id); sync.pushInBackground(); }
  }
  let saved = await store.update(C.queue, id, patch);
  if (to === 'approved') saved = await settleStage(store, saved, user, { silent });
  if (to === 'approved' && saved.stage === 'approved') saved = await publishWhenApproved(user, store, saved, { silent: true, takenSlugs });
  if (to === 'approved') for (const market of autoMarkets(saved)) inBackground(`${market.id}-texto`, () => refreshOnMarket(market, saved));
  invalidateProductCache();
  await touchCatalog(item, saved);
  await audit(user, {
    action: 'queue.stage', entity: 'queue', entityId: id,
    summary: `${item.productSnapshot.name}: ${QUEUE_STAGES[item.stage].label} → ${QUEUE_STAGES[to].label}${cleanNote ? ` (${cleanNote})` : ''}`,
    before: { stage: item.stage }, after: { stage: to }
  });
  if (to === 'review' && saved.autoPublish) {
    const boss = await autoApprover(saved);
    if (!boss) saved = await store.update(C.queue, id, { autoPublish: null }); // quem mandou não aprova mais: espera o dono
    else {
      const done = await transitionQueue(boss, id, { to: 'approved', note: 'Publicado sozinho: já tinha mandado vender' }, { silent, takenSlugs });
      return decorated((await publishAutoOnMarkets(id)) || done, user);
    }
  }
  if (!silent) await notifyStage(user, item, saved, cleanNote);
  return decorated(saved, user);
}

// Falta ir para lá sozinho? Nunca o que já está lá, o que já foi numa planilha (sairia repetido) nem o que
// já foi recusado (espera alguém ver o motivo).
export function waitsForMarket(item, marketId) {
  const l = item.listings?.[marketId] || {};
  return !!item.autoPublish && item.stage === 'approved' && (item.channels || []).some(c => c.id === marketId)
    && l.status !== 'done' && !l.sheetAt && !l.contentError;
}
// Estava esperando aprovação quando o dono ligou a chave: aprova em nome dele.
export async function approveOnItsOwn(id) {
  const store = getStore();
  const item = await store.get(C.queue, id);
  if (item?.stage !== 'review' || !item.autoPublish) return null;
  const boss = await autoApprover(item);
  if (!boss) { await store.update(C.queue, id, { autoPublish: null }); return null; }
  const done = await transitionQueue(boss, id, { to: 'approved', note: 'Publicado sozinho: já tinha mandado vender' }, { silent: true });
  return (await publishAutoOnMarkets(id)) || done;
}
// Coloca nos lugares ligados em que falta. Devolve o anúncio, ou null se não havia nada para fazer (ou se
// estava tudo fora do ar: a próxima rodada tenta de novo).
export async function publishAutoOnMarkets(id) {
  const store = getStore();
  let changed = false;
  for (const marketId of await linkedMarkets()) {
    const item = await store.get(C.queue, id);
    if (!item || !waitsForMarket(item, marketId) || !(await autoApprover(item))) continue;
    const { the, at, sync } = MARKET_SERVICES[marketId];
    try {
      const { stock } = sync.wantedFor(item, await getProduct(item.productId));
      if (REGULATED.test(plain(`${item.content?.title} ${item.productSnapshot?.name}`))) throw badRequest(`Parece remédio ou veneno, e ${the} pode proibir. Se puder vender lá, toque em “Colocar à venda ${at}”.`);
      if (!(stock > 0)) throw badRequest(`Sem estoque no sistema da loja. Quando chegar, toque em “Colocar à venda ${at}”.`);
      await publishToMarket(AGENT_USER, marketId, id, { auto: true });
    } catch (error) {
      if (error.offline || error.busy) continue; // fora do ar, ou outra rodada já está mandando
      await store.merge(C.queue, id, { listings: { [marketId]: { contentError: error.message } } });
    }
    changed = true;
  }
  return changed ? store.get(C.queue, id) : null;
}

// Quando todos os canais escolhidos estão publicados, o item vai para "Publicado".
// Se algum canal deixar de estar publicado, volta para "Aprovado".
export async function settleStage(store, item, user, { silent = false } = {}) {
  const allDone = (item.channels || []).every(c => item.listings?.[c.id]?.status === 'done');
  if (allDone && item.stage === 'approved') {
    const history = [...(item.stageHistory || []), { from: 'approved', to: 'published', at: now(), by: user.name, note: 'Todos os canais publicados' }];
    const saved = await store.update(C.queue, item.id, { stage: 'published', stageHistory: history, updatedAt: now() });
    if (!silent) await notifyOnSale(user, saved);
    return saved;
  }
  if (!allDone && item.stage === 'published') {
    const history = [...(item.stageHistory || []), { from: 'published', to: 'approved', at: now(), by: user.name, note: 'Um canal saiu do ar' }];
    return store.update(C.queue, item.id, { stage: 'approved', stageHistory: history, updatedAt: now() });
  }
  return item;
}

export async function loadForListing(user, id, channelId) {
  const store = getStore();
  const item = await store.get(C.queue, id);
  if (!item) throw notFound('Item da fila não encontrado.');
  await requirePreparer(user, 'coloca à venda');
  if (!['approved', 'published'].includes(item.stage)) throw badRequest('Só dá para colocar à venda depois de aprovado.');
  const channel = (item.channels || []).find(c => c.id === channelId);
  if (!channel) throw badRequest('Este produto não foi escolhido para vender nesse lugar.');
  return { store, item, channel };
}

// Endereço único do produto no site (usa o título; se repetir, acrescenta o SKU).
// `takenSlugs`: no lote, a lista de endereços já usados é lida uma vez só e reaproveitada.
async function uniqueSlug(store, item, takenSlugs = null) {
  if (item.slug) return item.slug;
  const base = slugify(item.content?.title || item.productSnapshot.name);
  const taken = takenSlugs || new Set((await store.list(C.queue)).filter(i => i.id !== item.id && i.slug).map(i => i.slug));
  let slug = taken.has(base) ? `${base}-${slugify(item.productSnapshot.sku || item.productId)}` : base;
  for (let n = 2; taken.has(slug); n++) slug = `${base}-${n}`;
  return slug;
}


// Site próprio: coloca o produto no catálogo lido pelo site (GET /api/store/catalog).
export async function publishToSite(user, id, { takenSlugs = null, silent = false } = {}) {
  const { store, item, channel } = await loadForListing(user, id, 'site');
  if (channel.integration !== 'site') throw badRequest('Este lugar de venda não é o site da loja.');
  return placeOnSite(user, store, item, { takenSlugs, silent });
}

// Aprovou: entra no site na mesma hora, sem esperar alguém tocar em "Colocar à venda no site".
// Quem aprova já tem autoridade para isso. Se faltar algum dado do site, fica "Aprovado" como antes.
async function publishWhenApproved(user, store, item, { silent = false, takenSlugs = null } = {}) {
  const channel = (item.channels || []).find(c => c.integration === 'site');
  if (!channel || item.listings?.[channel.id]?.status === 'done') return item;
  if ([...contentProblems(item), ...siteProblems(item)].length) return item;
  try {
    await placeOnSite(user, store, item, { silent, channelId: channel.id, takenSlugs });
    return (await store.get(C.queue, item.id)) || item;
  } catch (error) {
    console.error('[fila] aprovado, mas não entrou no site:', item.productSnapshot?.name, error);
    return item;
  }
}

async function placeOnSite(user, store, item, { takenSlugs = null, silent = false, channelId = 'site' } = {}) {
  const id = item.id;
  const missing = [...contentProblems(item), ...siteProblems(item)];
  if (missing.length) throw badRequest('Para colocar à venda no site, preencha em “Texto e fotos do anúncio”: ' + missing.join(', ') + '.');
  const slug = await uniqueSlug(store, item, takenSlugs);
  takenSlugs?.add(slug);
  const listing = { status: 'done', manual: false, publishedAt: now(), by: user.name, externalId: slug, url: siteProductUrl(slug) };
  let saved = await store.update(C.queue, id, { slug, listings: { ...item.listings, [channelId]: listing }, updatedAt: now(), updatedBy: user.id });
  saved = await settleStage(store, saved, user, { silent });
  invalidateProductCache();
  await touchCatalog(saved);
  await audit(user, { action: 'queue.publish_site', entity: 'queue', entityId: id, summary: `Publicou ${item.productSnapshot.name} no site (/${slug})` });
  return decorated(saved, user);
}

// Cadastro em grade (tela Produtos): vários produtos de uma vez. Para cada um, usa os mesmos passos
// e regras da ficha — escolhe (se ainda não está em Anúncios), grava texto e fotos, manda para
// aprovação e, para quem pode aprovar e pediu `publish`, aprova e coloca à venda no site.
// Um produto com problema não para os outros: cada um volta com ok/erro. Catálogo refeito no fim.
const BULK_MAX = 30;
export async function bulkPrepare(user, input) {
  const entries = Array.isArray(input.items) ? input.items : [];
  if (!entries.length) throw badRequest('Escolha pelo menos um produto.');
  if (entries.length > BULK_MAX) throw badRequest(`Mande no máximo ${BULK_MAX} produtos de cada vez.`);
  // Antes de escolher qualquer produto: quem não prepara não cria nada pela metade.
  await requirePreparer(user, 'cadastra os produtos');
  const publish = input.publish === true && canApprove(user);
  const store = getStore();
  const queue = await store.list(C.queue);
  const takenSlugs = new Set(queue.filter(i => i.slug).map(i => i.slug));
  const results = [];
  const toApprove = [];
  const quiet = { silent: true }; // um aviso só no fim, não um por produto
  await withDeferredCatalog(async () => {
    for (const entry of entries) {
      const productId = String(entry?.productId ?? '');
      try {
        let item = queue.find(i => i.productId === productId && i.stage !== 'archived');
        if (!item) {
          if (!isPricer(user)) throw forbidden('O dono precisa colocar este produto à venda primeiro.');
          item = await selectProduct(user, { productId, packageId: entry.packageId, channels: [{ id: 'site', price: entry.price }] }, quiet);
        }
        if (['selected', 'preparing'].includes(item.stage)) {
          item = await updateContent(user, item.id, entry.content || {});
          item = await transitionQueue(user, item.id, { to: 'review' }, quiet);
        }
        if (publish && item.stage === 'review') item = await transitionQueue(user, item.id, { to: 'approved' }, quiet);
        const sitePending = (item.channels || []).some(c => c.integration === 'site') && item.listings?.site?.status !== 'done';
        if (publish && ['approved', 'published'].includes(item.stage) && sitePending) item = await publishToSite(user, item.id, { takenSlugs, silent: true });
        if (item.stage === 'review') toApprove.push(item);
        results.push({ productId, ok: true, id: item.id, stage: item.stage, url: item.listings?.site?.url || '' });
      } catch (error) {
        results.push({ productId, ok: false, error: error.message });
      }
    }
  });
  await notifyToApprove(user, toApprove);
  return { results };
}

// "Mandar preparar" vários (tela Produtos, com "Cada um faz a sua parte" ligado): o dono marca os
// produtos, escolhe onde vender e manda; cada um entra em Anúncios como "Escolhido", com o preço da
// loja em cada lugar (o dono ajusta depois na ficha), e a pessoa de Vendas na internet prepara.
// Mesmas regras de "Colocar à venda" (selectProduct). Um produto com problema não para os outros.
export async function bulkSelect(user, input) {
  if (!isPricer(user)) throw forbidden('Só o dono (ou o gerente que pode aprovar) escolhe o que vender.');
  const productIds = [...new Set((Array.isArray(input.productIds) ? input.productIds : []).map(id => String(id ?? '').trim()).filter(Boolean))];
  if (!productIds.length) throw badRequest('Marque pelo menos um produto.');
  if (productIds.length > BULK_MAX) throw badRequest(`Mande no máximo ${BULK_MAX} produtos de cada vez.`);
  const channelIds = [...new Set((Array.isArray(input.channels) ? input.channels : []).map(id => String(id ?? '').trim()).filter(Boolean))];
  if (!channelIds.length) throw badRequest('Escolha pelo menos um lugar para vender.');
  const results = [];
  const sent = [];
  for (const productId of productIds) {
    try {
      const item = await selectProduct(user, {
        productId, channels: channelIds.map(id => ({ id })),
        priority: input.priority, notes: input.notes, campaignId: input.campaignId
      }, { silent: true });
      sent.push(item);
      results.push({ productId, ok: true, id: item.id, name: item.productSnapshot.name });
    } catch (error) {
      results.push({ productId, ok: false, error: error.message });
    }
  }
  // Um aviso só para o lote. Com o agente de IA ligado, o aviso vem quando ele terminar.
  if (!(await queueForAgent(sent, { by: user.name, auto: await autoStamp(user) }))) await notifyToPrepare(user, sent);
  return { results };
}

// ---------------------------------------------------------------------------
// Shopee e Mercado Livre (com a conta ligada)
// ---------------------------------------------------------------------------
async function loadForMarket(user, marketId, id) {
  const market = MARKET_SERVICES[marketId];
  if (!market) throw notFound('Lugar de venda não encontrado.');
  const loaded = await loadForListing(user, id, marketId);
  if (!(await market.linked())) throw badRequest(`A conta ${market.of} ainda não está ligada. Ligue em Ajustes › Conexões.`);
  return { ...loaded, market, state: (await loaded.store.get(C.integrations, marketId)) || {} };
}

// Sugestões para a pessoa conferir antes de mandar (categoria, marca, o que o lugar obriga).
export async function marketForm(user, marketId, id, { categoryId } = {}) {
  const { market, item, channel, state } = await loadForMarket(user, marketId, id);
  const [form, product] = await Promise.all([market.listingForm(item, { categoryId, state }), getProduct(item.productId)]);
  return { ...form, price: channel.price, stock: market.sync.wantedFor(item, product).stock };
}

// Peso e medidas da embalagem preenchidos na tela de colocar à venda: ficam no anúncio e valem também para o
// frete do site. Não passam por nova aprovação (são a caixa, não o texto nem as fotos).
export async function saveBox(store, user, item, box) {
  if (!box || typeof box !== 'object') return item;
  const size = {
    weightKg: optionalNumber(box.weightKg, 'Peso'), heightCm: optionalNumber(box.heightCm, 'Altura da embalagem'),
    widthCm: optionalNumber(box.widthCm, 'Largura da embalagem'), lengthCm: optionalNumber(box.lengthCm, 'Comprimento da embalagem')
  };
  const c = item.content || {};
  // Vendido por kg e sem peso próprio: a medida já é o peso, não precisa repetir.
  if (!c.weightKg && c.measureUnit === 'kg' && size.weightKg === c.measureValue) size.weightKg = null;
  // Igual ao que já estava: só grava se for a conferência do que a IA estimou.
  const complete = (size.weightKg || c.measureUnit === 'kg') && size.heightCm && size.widthCm && size.lengthCm;
  if (Object.keys(size).every(k => size[k] === (c[k] ?? null)) && !(item.agent?.dimsEstimated && complete)) return item;
  const saved = await store.update(C.queue, item.id, {
    content: { ...c, ...size }, updatedAt: now(), updatedBy: user.id,
    ...(item.agent?.dimsEstimated ? { agent: { ...item.agent, dimsEstimated: false, dimsCheckedBy: user.name, dimsCheckedAt: now() } } : {})
  });
  await touchCatalog(item, saved);
  await audit(user, { action: 'queue.content', entity: 'queue', entityId: item.id, summary: `Preencheu peso e medidas de ${item.productSnapshot.name}`, before: item, after: saved });
  return saved;
}

const sending = new Set();
const SENDING_MS = 3 * 60_000;
// Cria o anúncio lá; se ele já existe (pausado ou à venda), atualiza em vez de criar outro.
// input: { name, categoryId, brand, attributes: { id: { values, unit } }, box, … } ou { auto: true } (sugestões).
export async function publishToMarket(user, marketId, id, input = {}) {
  const loaded = await loadForMarket(user, marketId, id);
  const { store, channel, market, state } = loaded;
  const { sync, at } = market;
  let { item } = loaded;
  const current = item.listings?.[marketId] || {};
  if (current.status === 'done' && !current.auto) throw conflict(`Este anúncio foi marcado como feito à mão ${at}. Para o portal cuidar dele, toque em “Deixar no automático”.`);
  if (current.status === 'done' && input.auto) throw conflict(`Este anúncio já está à venda ${at}.`);
  const key = `${marketId}:${id}`;
  if (sending.has(key) || Date.now() - Date.parse(current.sendingAt || 0) < SENDING_MS) throw Object.assign(conflict(`Este anúncio está sendo enviado ${market.to} agora. Espere um pouco.`), { busy: true });
  sending.add(key);
  try {
    item = await saveBox(store, user, item, input.box);
    const choices = await market.readChoices(item, input, { state, pick: agentEnabled() ? pickOptions : null });
    const product = await getProduct(item.productId);
    const { price, stock } = sync.wantedFor(item, product);
    await store.merge(C.queue, id, { listings: { [marketId]: { sendingAt: now() } } });
    let itemId = item[marketId]?.itemId;
    let contentError = '';
    if (itemId && !(await market.inspectItem(itemId)).exists) itemId = null; // apagado lá: cria de novo
    if (itemId) {
      await market.updateItem(item, choices, itemId);
      await sync.trackItem(item, product, { itemId, problem: '' });
      await sync.pushPending({ retryNow: true });
      const entry = await sync.entryOf(id);
      if (entry?.error) {
        if (current.status !== 'done') await sync.hideItem(id);
        throw badRequest(entry.error);
      }
    } else {
      const known = Object.values(await sync.readEntries()).map(e => String(e.itemId || ''));
      itemId = await market.createItem(item, choices, { price, stock, known });
      await store.merge(C.queue, id, { [marketId]: { itemId } }); // se algo falhar daqui para a frente, não cria outro igual
      await sync.trackItem(item, product, { itemId, sentPrice: price, sentStock: stock, sentHidden: false, error: '', problem: '' });
      await market.settle?.(item, choices, itemId).catch(error => { contentError = `O anúncio entrou, mas a descrição não foi: ${error.message} Toque em “Mudar dados ${at}” para mandar.`; });
    }
    const fresh = await store.get(C.queue, id); // o envio demora: relê para não desfazer outra mudança
    const listing = {
      status: 'done', auto: true, manual: false, externalId: itemId, url: await market.itemUrl(itemId),
      publishedAt: current.status === 'done' ? current.publishedAt : now(), by: current.status === 'done' ? current.by : user.name,
      ...(contentError ? { contentError } : {}),
      ...(current.status === 'done' && current.needsUpdate ? { needsUpdate: true } : {}) // promoção ainda por cadastrar lá
    };
    let saved = await store.update(C.queue, id, { [marketId]: { ...choices, itemId }, listings: { ...fresh.listings, [marketId]: listing }, updatedAt: now(), updatedBy: user.id });
    saved = await settleStage(store, saved, user, { silent: input.auto === true });
    invalidateProductCache();
    const defaults = !input.auto && market.remember(choices);
    if (defaults) await setIntegrationState(marketId, defaults);
    await audit(user, {
      action: `queue.publish_${marketId}`, entity: 'queue', entityId: id,
      summary: `${current.status === 'done' ? 'Atualizou' : 'Colocou à venda'} ${item.productSnapshot.name} ${at} por R$ ${channel.price.toFixed(2).replace('.', ',')} (${choices.categoryPath})`
    });
    return decorated(saved, user);
  } catch (error) {
    await store.merge(C.queue, id, { listings: { [marketId]: { sendingAt: null } } });
    throw error;
  } finally {
    sending.delete(key);
  }
}

// "Corrigir anúncio" aprovado de novo: o texto e as fotos novos vão para lá em segundo plano.
async function refreshOnMarket(market, item) {
  let patch = { contentError: '' };
  try {
    // Anúncio feito lá à mão e adotado pelo portal: a categoria não foi escolhida aqui, então só avisa.
    if (!item[market.id]?.categoryId) patch = { contentError: `O texto ou as fotos mudaram. Toque em “Mudar dados ${market.at}” para mandar.` };
    else await market.updateItem(item, market.savedChoices(item), item[market.id].itemId);
  } catch (error) {
    patch = { contentError: `O texto e as fotos novos não foram: ${error.message}` };
  }
  if (patch.contentError || item.listings[market.id].contentError) await getStore().merge(C.queue, item.id, { listings: { [market.id]: patch } });
}

// Anúncio feito à mão lá: com a conta ligada, o portal passa a cuidar do preço e do estoque.
// Devolve o número do anúncio, ou null quando continua à mão (sem número, conta desligada ou anúncio
// com variações dentro dele, que o portal não controla).
async function adoptItem(market, item, url, externalId) {
  const account = await market?.linked();
  const ref = account && market.parseItemRef(url, externalId);
  if (!ref) return null;
  const found = ref.shopId && ref.shopId !== String(account) ? { mine: false } : await market.inspectItem(ref.itemId);
  if (found.mine === false && (found.exists || ref.shopId)) throw badRequest('Esse link é de um anúncio de outra loja. Confira o link.');
  if (!found.exists) throw badRequest(`Não achei esse anúncio na conta da loja ${market.at}. Confira o link ou o número.`);
  if (found.hasVariations) return null;
  await market.sync.trackItem(item, await getProduct(item.productId), { itemId: ref.itemId, sentPrice: null, sentStock: null, sentHidden: false, problem: '' });
  return ref.itemId;
}

// Marketplaces: a pessoa anunciou no painel do canal e registra aqui o link/código.
export async function recordListing(user, id, channelId, input) {
  const { store, item, channel } = await loadForListing(user, id, channelId);
  if (channel.integration === 'site') throw badRequest('Para o site da loja, use o botão "Colocar à venda no site".');
  const url = clean.text(input.url, { max: 500, label: 'Link do anúncio' });
  if (url && !/^https:\/\/\S+$/.test(url)) throw badRequest('O link do anúncio precisa começar com https://');
  const externalId = clean.text(input.externalId, { max: 120, label: 'Código do anúncio' });
  // Subiu pela planilha e ainda sem link: dá para confirmar que atualizou sem colar nada.
  const fromSheet = item.listings?.[channelId]?.status === 'done' && item.listings[channelId].viaSheet;
  if (!url && !externalId && !fromSheet) throw badRequest('Cole o link ou o número do anúncio, para a equipe poder conferir.');
  const listing = { status: 'done', manual: true, by: user.name, publishedAt: now(), url, externalId, note: clean.text(input.note, { max: 500 }), ...(fromSheet ? { viaSheet: true } : {}) };
  const market = MARKET_SERVICES[channelId];
  const adopted = await adoptItem(market, item, url, externalId);
  if (adopted) Object.assign(listing, { auto: true, manual: false, externalId: adopted, url: url || await market.itemUrl(adopted) });
  let saved = await store.update(C.queue, id, {
    listings: { ...item.listings, [channelId]: listing }, updatedAt: now(), updatedBy: user.id,
    ...(adopted ? { [channelId]: { ...item[channelId], itemId: adopted } } : {})
  });
  if (adopted) market.sync.pushInBackground();
  saved = await settleStage(store, saved, user);
  invalidateProductCache();
  await audit(user, { action: 'queue.listing', entity: 'queue', entityId: id, summary: `Registrou anúncio de ${item.productSnapshot.name} em ${channel.name}` });
  return decorated(saved, user);
}

// Tira do site (sai do catálogo) ou desfaz o registro de um marketplace.
export async function removeListing(user, id, channelId) {
  const { store, item, channel } = await loadForListing(user, id, channelId);
  const before = item.listings?.[channelId];
  if (before?.status !== 'done') throw badRequest(`${channel.name} ainda não está marcado como à venda.`);
  const market = before.auto ? MARKET_SERVICES[channelId] : null;
  let pending = false;
  if (market) {
    await market.sync.hideItem(id);
    await market.sync.pushPending({ retryNow: true });
    pending = !(await market.sync.entryOf(id))?.sentHidden;
  }
  const listing = { status: 'idle', externalId: '', url: '', publishedAt: null, removedAt: now(), removedBy: user.name };
  let saved = await store.update(C.queue, id, { listings: { ...item.listings, [channelId]: listing }, updatedAt: now(), updatedBy: user.id });
  saved = await settleStage(store, saved, user);
  invalidateProductCache();
  await touchCatalog(item);
  await audit(user, {
    action: 'queue.listing_removed', entity: 'queue', entityId: id,
    summary: channel.integration === 'site' || market ? `Tirou ${item.productSnapshot.name} ${market ? market.of : 'do site'}` : `Desfez o registro de ${item.productSnapshot.name} em ${channel.name}`
  });
  return { ...(await decorated(saved, user)), ...(pending ? { warning: `${market.name}: sem resposta agora. O portal continua tentando pausar o anúncio lá.` } : {}) };
}
