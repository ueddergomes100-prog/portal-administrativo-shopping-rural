// Clube Shopping Rural (fidelidade): regras usadas pelo servidor, pelo portal e pelo app.
// Dinheiro aqui é sempre em CENTAVOS (número inteiro), para a conta nunca ficar torta.

// PONTO DE PARTIDA, para montar e testar: os valores de verdade são os que o dono salvar
// (settings/club). `enabled` começa desligado: sem isso ninguém se cadastra.
export const DEFAULT_CLUB = {
  enabled: false,
  pointsPerReal: 1,
  rewardDays: 90, // validade do vale depois da troca
  rewards: [
    { id: 'vale-10', value: 1000, cost: 1000, minPurchase: 10000 },
    { id: 'vale-30', value: 3000, cost: 3000, minPurchase: 25000 },
    { id: 'vale-60', value: 6000, cost: 6000, minPurchase: 40000 }
  ],
  cashbackMinPurchase: 0, // compra mínima para usar o cashback
  receiptDays: 7, // "Esqueci de falar o CPF": prazo para lançar a nota no app (0 = desligado)
  receiptsPerMonth: 4, // e quantas notas por sócio em 30 dias
  offers: [] // { id, sku, name, photo, group, price, clubPrice, until, maxQty }
};

// Filtros das ofertas no app (os desenhos e nomes ficam no app, em GROUPS).
export const OFFER_GROUPS = { caes: 'Cães', gatos: 'Gatos', farmacia: 'Farmácia', campo: 'Campo' };

export const onlyDigits = value => String(value ?? '').replace(/\D/g, '');

export function validCpf(value) {
  const cpf = onlyDigits(value);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  for (const size of [9, 10]) {
    let sum = 0;
    for (let i = 0; i < size; i++) sum += Number(cpf[i]) * (size + 1 - i);
    if (((sum * 10) % 11) % 10 !== Number(cpf[size])) return false;
  }
  return true;
}

export const formatCpf = value => onlyDigits(value).slice(0, 11)
  .replace(/(\d{3})(\d)/, '$1.$2').replace(/(\d{3})\.(\d{3})(\d)/, '$1.$2.$3').replace(/(\d{3})\.(\d{3})\.(\d{3})(\d)/, '$1.$2.$3-$4');
export const maskCpf = value => { const c = onlyDigits(value); return c.length === 11 ? `***.${c.slice(3, 6)}.${c.slice(6, 9)}-**` : ''; };

// Número do cartão da Carteira: 8 algarismos, o último confere os outros. No QR code vai com "SR" na frente, para
// ninguém confundir com CPF. Devolve só os algarismos, ou '' se não for um cartão.
const cardDigit = seven => { let sum = 0; for (let i = 0; i < 7; i++) { const n = Number(seven[i]) * (i % 2 ? 1 : 2); sum += n > 9 ? n - 9 : n; } return String((10 - (sum % 10)) % 10); };
export const makeCardNumber = seven => seven + cardDigit(seven);
export const cardInQr = number => `SR${number}`;
export const formatCard = number => `${number.slice(0, 4)} ${number.slice(4)}`;
export function cardNumber(value) {
  const number = /^(?:SR)?(\d{8})$/i.exec(String(value ?? '').replace(/[\s.-]/g, ''))?.[1] || '';
  return number && cardDigit(number) === number[7] ? number : '';
}

// Chave da nota (NFC-e, 44 números), lida do QR code ou digitada. O último número confere os outros.
// No QR, a chave vem no endereço: ...?p=<chave>|2|1|...  (ou ?chNFe=<chave>).
export function receiptKey(value) {
  const text = String(value ?? '');
  const inLink = /[?&](?:p|chNFe)=(\d{44})(?!\d)/i.exec(text);
  const key = inLink ? inLink[1] : /^[\d\s.-]+$/.test(text) ? onlyDigits(text) : '';
  if (key.length !== 44 || key.slice(20, 22) !== '65') return '';
  let sum = 0;
  for (let i = 0; i < 43; i++) sum += Number(key[42 - i]) * (2 + (i % 8));
  const digit = sum % 11 < 2 ? 0 : 11 - (sum % 11);
  return digit === Number(key[43]) ? key : '';
}

export const toCents = reais => Math.round(Number(reais) * 100);
export const pointsFor = (totalCents, rules) => Math.max(0, Math.floor((totalCents / 100) * rules.pointsPerReal + 1e-9));

// Cashback do preço de sócio: a diferença entre o que a pessoa pagou por unidade e o preço de sócio.
// Quem já pagou menos (promoção, desconto no caixa) não ganha de novo.
export function cashbackFor(items, offers, day) {
  let cents = 0;
  for (const offer of offers || []) {
    if (offer.until && day > offer.until) continue;
    if (offer.from && day < offer.from) continue;
    let left = offer.maxQty || Infinity;
    for (const item of items || []) {
      if (String(item.sku) !== String(offer.sku) || !(item.qty > 0)) continue;
      const qty = Math.min(item.qty, left);
      left -= qty;
      cents += Math.round(Math.max(0, item.total / item.qty - offer.clubPrice) * qty);
      if (left <= 0) break;
    }
  }
  return cents;
}
