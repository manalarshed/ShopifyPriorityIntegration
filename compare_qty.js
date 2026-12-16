/**
 * Compare Priority ITMT_BALANCE vs Shopify inventory for SHOWINWEB products.
 * Usage: node compare_qty.js
 */
const axios = require('axios');
require('dotenv').config();

const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID;
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const PRIORITY_BASE_URL = process.env.PRIORITY_BASE_URL;
const PRIORITY_USERNAME = process.env.PRIORITY_USERNAME;
const PRIORITY_PAT = process.env.PRIORITY_PAT;
const API = '2026-04';

function requireEnv() {
  const missing = [
    'SHOPIFY_STORE',
    'SHOPIFY_CLIENT_ID',
    'SHOPIFY_CLIENT_SECRET',
    'PRIORITY_BASE_URL',
    'PRIORITY_USERNAME',
    'PRIORITY_PAT',
  ].filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`Missing env: ${missing.join(', ')}`);
}

async function getShopifyToken() {
  const res = await axios.post(
    `https://${SHOPIFY_STORE}/admin/oauth/access_token`,
    new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: SHOPIFY_CLIENT_ID,
      client_secret: SHOPIFY_CLIENT_SECRET,
    }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  return res.data.access_token;
}

async function getPriorityProducts() {
  const res = await axios.get(`${PRIORITY_BASE_URL}/LOGPART`, {
    auth: { username: PRIORITY_USERNAME, password: PRIORITY_PAT },
    params: {
      $filter: "SHOWINWEB eq 'Y'",
      $select: 'PARTNAME, PARTDES, ITMT_BALANCE',
    },
  });
  return res.data.value;
}

async function getAllShopifyProducts(token) {
  const headers = { 'X-Shopify-Access-Token': token };
  const products = [];
  let pageInfo = null;
  do {
    const params = pageInfo
      ? { limit: 250, page_info: pageInfo }
      : { limit: 250 };
    const res = await axios.get(
      `https://${SHOPIFY_STORE}/admin/api/${API}/products.json`,
      { headers, params }
    );
    products.push(...res.data.products);
    const link = res.headers.link || '';
    const m = link.match(/<[^>]*page_info=([^&>]+)[^>]*>;\s*rel="next"/);
    pageInfo = m ? m[1] : null;
  } while (pageInfo);
  return products;
}

async function main() {
  requireEnv();
  const token = await getShopifyToken();
  console.log('📦 Fetching Priority products...');
  const priority = await getPriorityProducts();
  console.log(`   ${priority.length} products`);

  console.log('🛒 Fetching Shopify products...');
  const shopify = await getAllShopifyProducts(token);
  console.log(`   ${shopify.length} products`);

  const bySku = new Map();
  for (const p of shopify) {
    for (const v of p.variants || []) {
      if (!v.sku) continue;
      bySku.set(v.sku, {
        title: p.title,
        productId: p.id,
        variantId: v.id,
        inventory_quantity: v.inventory_quantity,
        inventory_management: v.inventory_management,
      });
    }
  }

  const mismatches = [];
  const missing = [];
  let matched = 0;

  for (const item of priority) {
    const sku = item.PARTNAME;
    const expectedQty = item.ITMT_BALANCE != null ? parseInt(item.ITMT_BALANCE, 10) : 0;
    const s = bySku.get(sku);
    if (!s) {
      missing.push({ sku, title: item.PARTDES, priorityQty: expectedQty });
      continue;
    }
    const shopQty = s.inventory_quantity != null ? parseInt(s.inventory_quantity, 10) : 0;
    if (shopQty !== expectedQty) {
      mismatches.push({
        sku,
        title: item.PARTDES,
        priorityQty: expectedQty,
        shopifyQty: shopQty,
        productId: s.productId,
      });
    } else {
      matched++;
    }
  }

  const summary = {
    priorityProducts: priority.length,
    matched,
    qtyMismatch: mismatches.length,
    missingInShopify: missing.length,
  };

  console.log('\n========== QTY COMPARE ==========');
  console.log(JSON.stringify(summary, null, 2));

  if (mismatches.length) {
    console.log('\n--- Quantity mismatches ---');
    for (const m of mismatches.slice(0, 100)) {
      console.log(
        `SKU ${m.sku} | ${m.title} | Priority=${m.priorityQty} Shopify=${m.shopifyQty}`
      );
    }
    if (mismatches.length > 100) {
      console.log(`... and ${mismatches.length - 100} more`);
    }
  }

  if (missing.length) {
    console.log(`\n--- Missing in Shopify (${missing.length}) ---`);
    for (const m of missing.slice(0, 50)) {
      console.log(`SKU ${m.sku} | ${m.title} | Priority qty=${m.priorityQty}`);
    }
  }

  const fs = require('fs');
  const out = '/tmp/qty_compare_report.json';
  fs.writeFileSync(
    out,
    JSON.stringify(
      { summary, mismatches, missing, generatedAt: new Date().toISOString() },
      null,
      2
    )
  );
  console.log(`\nFull report: ${out}`);
}

main().catch((err) => {
  console.error('❌', err.response?.data || err.message);
  process.exit(1);
});
