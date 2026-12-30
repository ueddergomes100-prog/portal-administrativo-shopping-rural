// Visão geral: o que precisa da atenção de cada papel agora.
import { getStore, C } from '../store/index.js';
import { listIntegrations } from './integrations.js';
import { listAudit } from '../audit.js';
import { getChannels, getWorkflow } from './settings.js';
import { linkedShopId } from '../integrations/shopee.js';
import { waitsForSheet } from './shopee-sheet.js';
import { TASK_ROLES } from './promotion-channels.js';
import { canApprove, promotionPhase, todayInSaoPaulo, QUEUE_STAGES, isPreparer, isOnSale, MARKETS } from '../../public/shared/domain.js';

// AAAA-MM-DD -> DD/MM/AAAA para textos prontos da lista "Sua vez".
const br = iso => (iso ? iso.split('-').reverse().join('/') : '—');

export async function dashboard(user) {
  const store = getStore();
  const [queue, campaigns, promotions, arts, leads, integrations, productCount, orders, users] = await Promise.all([
    store.list(C.queue), store.list(C.campaigns), store.list(C.promotions), store.list(C.arts), store.list(C.leads),
    listIntegrations(), store.count(C.products), store.list(C.orders), store.list(C.users)
  ]);
  const today = todayInSaoPaulo();
  const approver = canApprove(user);

  // O mesmo critério da tela Anúncios: à venda em algum lugar já conta como "À venda".
  const stageShown = i => (isOnSale(i) ? 'published' : i.stage);
  const pipeline = Object.keys(QUEUE_STAGES).map(stage => ({ stage, count: queue.filter(i => stageShown(i) === stage).length }));
  // Cada pendência é uma frase simples + o nome do botão que resolve (action).
  const todo = [];
  const push = (kind, id, title, detail, route, action) => todo.push({ kind, id, title, detail, route, action });
  const items = n => (n === 1 ? '1 item' : `${n} itens`);

  if (approver) {
    queue.filter(i => i.stage === 'review').forEach(i => push('queue', i.id, `Aprovar o anúncio de ${i.productSnapshot.name}`, 'Fotos e texto estão prontos. Confira antes de ir para a venda.', `fila/${i.id}`, 'Ver e aprovar'));
    arts.filter(a => a.status === 'awaiting_approval').forEach(a => push('arts', a.id, `Aprovar a arte “${a.title}”`, a.deadline ? `Precisa ficar pronta até ${br(a.deadline)}.` : 'A arte está pronta para você ver.', `artes/${a.id}`, 'Ver a arte'));
    campaigns.filter(c => c.status === 'awaiting_approval').forEach(c => push('campaigns', c.id, `Aprovar a campanha ${c.name}`, `De ${br(c.start)} a ${br(c.end)}.`, `campanhas/${c.id}`, 'Ver a campanha'));
    promotions.filter(p => p.status === 'awaiting_approval').forEach(p => push('promotions', p.id, `Aprovar a promoção ${p.name}`, `${p.items.length === 1 ? '1 produto' : `${p.items.length} produtos`} com preço especial, de ${br(p.start)} a ${br(p.end)}.`, `promocoes/${p.id}`, 'Ver a promoção'));
  }
  // Sem ninguém na função "Vendas na internet", quem prepara e coloca à venda é o dono ou o gerente.
  // Com "Cada um faz a sua parte" ligado, só ela prepara: se ninguém estiver na função, o dono é avisado.
  const hasSiteTeam = users.some(u => u.role === 'site' && u.active !== false);
  const workflow = await getWorkflow();
  if (workflow.split && !hasSiteTeam && user.role === 'owner') {
    push('team', 'workflow', 'Ninguém está preparando os anúncios', 'Na Equipe está ligado “Cada um faz a sua parte”, mas ninguém com acesso está na função Vendas na internet. Cadastre essa pessoa ou desligue a opção.', 'equipe', 'Abrir a Equipe');
  }
  if (user.role === 'site' || (!hasSiteTeam && isPreparer(user, workflow))) {
    queue.filter(i => ['selected', 'preparing'].includes(i.stage)).forEach(i => push('queue', i.id, `Preparar fotos e texto de ${i.productSnapshot.name}`, i.stage === 'selected' ? 'Este produto foi escolhido para vender na internet.' : 'Já começou. Termine e mande para aprovação.', `fila/${i.id}`, 'Preparar'));
    // Shopee sem a loja ligada: um lembrete só, com a planilha, em vez de um por produto.
    const bySheet = new Set((await linkedShopId()) ? [] : queue.filter(i => ['approved', 'published'].includes(i.stage) && waitsForSheet(i)).map(i => i.id));
    const toDownload = queue.filter(i => bySheet.has(i.id) && !i.listings?.shopee?.sheetAt).length;
    const toUpload = bySheet.size - toDownload;
    if (toDownload) push('queue', 'planilha-shopee', `Subir ${toDownload === 1 ? '1 produto' : `${toDownload} produtos`} na Shopee`, 'Veja o que está pronto, baixe a planilha e suba no painel da Shopee.', 'planilha-shopee', 'Abrir a planilha');
    if (toUpload) push('queue', 'planilha-shopee-subir', `Confirmar ${toUpload === 1 ? '1 produto' : `${toUpload} produtos`} da planilha da Shopee`, 'A planilha foi baixada. Depois de subir no painel da Shopee, toque em “Já subi”.', 'planilha-shopee', 'Abrir a planilha');
    // Aprovados (ou já à venda com marketplace a atualizar) que ainda têm canal pendente.
    queue.filter(i => ['approved', 'published'].includes(i.stage)).forEach(i => {
      const pending = (i.channels || []).filter(c => (i.listings?.[c.id]?.status !== 'done' && !(c.id === 'shopee' && bySheet.has(i.id))) || i.listings?.[c.id]?.needsUpdate || i.listings?.[c.id]?.syncError || i.listings?.[c.id]?.contentError || i.listings?.[c.id]?.statusError);
      if (!pending.length) return;
      const outdated = pending.some(c => ['needsUpdate', 'syncError', 'contentError', 'statusError'].some(key => i.listings?.[c.id]?.[key]));
      push('queue', i.id, `${outdated ? 'Atualizar o anúncio de' : 'Colocar à venda:'} ${i.productSnapshot.name}`, `Falta em: ${pending.map(c => c.name).join(', ')}.`, `fila/${i.id}`, outdated ? 'Atualizar' : 'Colocar à venda');
    });
  }
  // Promoções aprovadas: Shopee/ML são cadastradas à mão — fica na lista até alguém marcar como feito.
  if (TASK_ROLES.includes(user.role) && promotions.some(p => Object.keys(p.channelTasks || {}).length)) {
    const channels = await getChannels();
    const channelName = id => channels.find(c => c.id === id)?.name || id;
    for (const p of promotions) {
      for (const [ch, task] of Object.entries(p.channelTasks || {})) {
        const count = (p.items || []).filter(i => i.channels?.[ch]).length;
        if (task.status === 'pending' && p.status === 'approved' && p.end >= today) {
          push('promotions', p.id, `${channelName(ch)}: cadastrar a promoção “${p.name}”`, `${count === 1 ? '1 produto' : `${count} produtos`}, de ${br(p.start)} a ${br(p.end)}. Os preços estão na promoção.`, `promocoes/${p.id}`, 'Ver os preços');
        } else if (task.status === 'undo') {
          push('promotions', p.id, `${channelName(ch)}: tirar a promoção “${p.name}”`, 'A promoção foi cancelada ou mudou. Volte os preços lá.', `promocoes/${p.id}`, 'Ver a promoção');
        }
      }
    }
  }
  // Pedidos do site esperando a equipe da loja.
  if (['owner', 'manager', 'site'].includes(user.role)) {
    // De marketplace: etiqueta e envio são no painel de lá (o portal só lembra).
    orders.filter(o => MARKETS[o.channel] && o.status === 'pago').forEach(o => push('orders', o.id, `Enviar pedido ${MARKETS[o.channel].of}: ${o.items?.[0]?.name || `pedido ${o.number}`}`, `Pedido ${o.number} · ${items(o.items?.length || 0)}${o.shipBy ? ` · despachar até ${br(todayInSaoPaulo(new Date(o.shipBy)))}` : ''}.${o.attention ? ` ${o.attention}` : ''}`, `pedidos/${o.id}`, 'Ver o pedido'));
    orders.filter(o => !MARKETS[o.channel] && o.status === 'pago').forEach(o => push('orders', o.id, `Separar o pedido de ${o.customer?.name || 'um cliente'}`, `Pedido ${o.number}, já pago · ${items(o.items?.length || 0)}.`, `pedidos/${o.id}`, 'Ver o pedido'));
    orders.filter(o => !MARKETS[o.channel] && o.status === 'separando').forEach(o => {
      const pickup = o.delivery?.method === 'retirada';
      push('orders', o.id, pickup ? `Avisar ${o.customer?.name || 'o cliente'} que pode retirar` : `Enviar o pedido de ${o.customer?.name || 'um cliente'}`, `Pedido ${o.number} · ${pickup ? 'vai buscar na loja' : 'entrega em casa'}.`, `pedidos/${o.id}`, 'Ver o pedido');
    });
  }
  if (user.role === 'marketing') {
    arts.filter(a => ['requested', 'in_progress', 'changes'].includes(a.status)).forEach(a => push('arts', a.id, `${a.status === 'changes' ? 'Corrigir' : 'Fazer'} a arte “${a.title}”`, `Pedida por ${a.createdBy?.name || 'alguém da equipe'}${a.deadline ? ` · prazo ${br(a.deadline)}` : ''}.`, `artes/${a.id}`, 'Ver o pedido'));
    arts.filter(a => a.status === 'approved').forEach(a => push('arts', a.id, `Avisar onde a arte “${a.title}” foi publicada`, 'A arte foi aprovada. Depois de postar, marque onde saiu.', `artes/${a.id}`, 'Marcar'));
  }
  // Próximos 60 dias: campanhas e promoções que começam ou estão rolando.
  const horizon = new Date(Date.parse(today + 'T12:00:00Z') + 60 * 86400_000).toISOString().slice(0, 10);
  const upcoming = [
    ...campaigns.filter(c => !['cancelled', 'done'].includes(c.status) && c.end >= today && c.start <= horizon)
      .map(c => ({ kind: 'campaign', id: c.id, name: c.name, start: c.start, end: c.end, status: c.status, route: `campanhas/${c.id}` })),
    ...promotions.filter(p => p.status !== 'cancelled' && p.end >= today && p.start <= horizon)
      .map(p => ({ kind: 'promotion', id: p.id, name: p.name, start: p.start, end: p.end, status: p.status, route: `promocoes/${p.id}` }))
  ].sort((a, b) => a.start.localeCompare(b.start)).slice(0, 8);

  const lateArts = arts.filter(a => !['approved', 'published'].includes(a.status) && a.deadline && a.deadline < today);
  return {
    today,
    pipeline,
    upcoming,
    todo: todo.slice(0, 30),
    counts: {
      products: productCount,
      queueOpen: queue.filter(i => !['published', 'archived'].includes(stageShown(i))).length,
      published: queue.filter(i => stageShown(i) === 'published').length,
      campaignsRunning: campaigns.filter(c => c.status === 'running').length,
      promotionsLive: promotions.filter(p => promotionPhase(p, today)?.key === 'active').length,
      artsOpen: arts.filter(a => !['published'].includes(a.status)).length,
      artsLate: lateArts.length,
      leadsOpen: leads.filter(l => !['won', 'lost', 'spam'].includes(l.status)).length
    },
    integrations: integrations.map(({ id, name, status, lastSyncAt, lastError }) => ({ id, name, status, lastSyncAt, lastError })),
    recent: ['owner', 'manager'].includes(user.role) ? await listAudit({ limit: 8 }) : []
  };
}
