// Planilha "Adicionar em massa" da Shopee: preenche o modelo oficial, baixado do painel do vendedor
// (server/assets/). Só acrescenta linhas na aba "Modelo" e textos na lista de textos do arquivo; o
// resto (cabeçalhos escondidos, listas, proteção) fica igual, porque a Shopee confere.
//
// Modelo novo da Shopee: troque o arquivo em server/assets/. As colunas são achadas pelo código que a
// Shopee deixa na linha 1 (ps_product_name…), não pela posição.
import fs from 'node:fs';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';

const TEMPLATE = new URL('../assets/shopee-modelo-2026-12-16.xlsx', import.meta.url);
const SHEET = 'xl/worksheets/sheet2.xml'; // aba "Modelo"
const STRINGS = 'xl/sharedStrings.xml';
const FIRST_ROW = 7; // 1 a 6: códigos, títulos e explicações
export const MAX_ROWS = 1000;

// Campo do produto -> código da coluna. Categoria e envio ficam em branco: a própria Shopee preenche
// (a lista de categorias do modelo só tem as que aceitam encomenda; ração e petisco nem aparecem lá).
const COLUMNS = {
  name: 'ps_product_name', description: 'ps_product_description', sku: 'ps_sku_parent_short', price: 'ps_price', stock: 'ps_stock',
  gtin: 'ps_gtin_code', weight: 'ps_weight', length: 'ps_length', width: 'ps_width', height: 'ps_height'
};
const PHOTO_COLUMNS = ['ps_item_cover_image', ...Array.from({ length: 8 }, (_, i) => `ps_item_image_${i + 1}`)];

const xml = text => String(text).replace(/\r\n?/g, '\n')
  .replace(/[^\t\n\x20-퟿-�\u{10000}-\u{10FFFF}]/gu, '') // o que o Excel não aceita
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const unxml = text => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

const letterToNumber = letters => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);

function readTemplate() {
  const files = unzipSync(new Uint8Array(fs.readFileSync(TEMPLATE)));
  const sheet = strFromU8(files[SHEET]);
  const strings = strFromU8(files[STRINGS]);
  const texts = [...strings.matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => unxml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join('')));
  // Linha 1: código de cada coluna ("ps_price|1|1").
  const columns = {};
  const firstRow = sheet.match(/<row [^>]*r="1"[^>]*>([\s\S]*?)<\/row>/)?.[1] || '';
  for (const [, letters, value] of firstRow.matchAll(/<c [^>]*?r="([A-Z]+)1"[^>]*>\s*<v>(\d+)<\/v>/g)) columns[texts[Number(value)].split('|')[0]] = letters;
  // Estilo de cada coluna: é ele que deixa a célula destravada para a pessoa corrigir no Excel.
  const styles = {};
  for (const [tag] of sheet.matchAll(/<col [^>]*>/g)) {
    const value = name => Number(tag.match(new RegExp(`${name}="(\\d+)"`))?.[1]);
    for (let n = value('min'); n <= value('max'); n++) styles[n] = value('style');
  }
  const missing = [...Object.values(COLUMNS), ...PHOTO_COLUMNS].filter(code => !columns[code]);
  if (missing.length || !sheet.includes('</sheetData>')) throw new Error(`O modelo da Shopee mudou: faltam as colunas ${missing.join(', ') || '(aba Modelo)'}.`);
  return { files, sheet, strings, count: texts.length, columns, styles };
}

let template = null;

// products: [{ name, description, sku, price, stock, gtin, weight, length, width, height, photos: [url] }] -> Buffer .xlsx
export function buildSheet(products) {
  template ??= readTemplate();
  const { files, sheet, strings, count, columns, styles } = template;
  const added = [];
  const addText = text => { added.push(`<si><t xml:space="preserve">${xml(text)}</t></si>`); return count + added.length - 1; };

  const rows = products.map((product, i) => {
    const r = FIRST_ROW + i;
    const values = Object.entries(COLUMNS).map(([key, code]) => [columns[code], product[key]]);
    product.photos.slice(0, PHOTO_COLUMNS.length).forEach((url, n) => values.push([columns[PHOTO_COLUMNS[n]], url]));
    const cells = values.filter(([, value]) => value !== '' && value !== null && value !== undefined)
      .map(([letters, value]) => ({ n: letterToNumber(letters), letters, value }))
      .sort((a, b) => a.n - b.n)
      .map(({ n, letters, value }) => {
        const style = Number.isFinite(styles[n]) ? ` s="${styles[n]}"` : '';
        return typeof value === 'number' ? `<c r="${letters}${r}"${style}><v>${value}</v></c>` : `<c r="${letters}${r}"${style} t="s"><v>${addText(value)}</v></c>`;
      });
    return `<row r="${r}">${cells.join('')}</row>`;
  });

  // Funções no replace: o texto do produto pode ter "$", que o replace trataria como código.
  const newStrings = strings
    .replace(/<sst [^>]*>/, tag => tag.replace(/ (count|uniqueCount)="(\d+)"/g, (_, name, n) => ` ${name}="${Number(n) + added.length}"`))
    .replace('</sst>', () => `${added.join('')}</sst>`);
  const newSheet = sheet.replace('</sheetData>', () => `${rows.join('')}</sheetData>`);
  return Buffer.from(zipSync({ ...files, [SHEET]: strToU8(newSheet), [STRINGS]: strToU8(newStrings) }, { level: 6 }));
}
