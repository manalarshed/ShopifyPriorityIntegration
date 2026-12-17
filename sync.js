const axios = require('axios');
const cron = require('node-cron');

require('dotenv').config();

const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_CLIENT_ID = process.env.SHOPIFY_CLIENT_ID;
const SHOPIFY_CLIENT_SECRET = process.env.SHOPIFY_CLIENT_SECRET;
const PRIORITY_BASE_URL = process.env.PRIORITY_BASE_URL;
const PRIORITY_USERNAME = process.env.PRIORITY_USERNAME;
const PRIORITY_PAT = process.env.PRIORITY_PAT;


async function getShopifyToken() {
  const response = await axios.post(
    `https://${SHOPIFY_STORE}/admin/oauth/access_token`,
    new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: SHOPIFY_CLIENT_ID,
      client_secret: SHOPIFY_CLIENT_SECRET,
    }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  return response.data.access_token;
}

async function getPriorityProductSkus() {
  // Lightweight list without image blobs (those blow Priority's max response size).
  const response = await axios.get(`${PRIORITY_BASE_URL}/LOGPART`, {
    auth: {
      username: PRIORITY_USERNAME,
      password: PRIORITY_PAT,
    },
    params: {
      $filter: "SHOWINWEB eq 'Y'",
      $select: 'PARTNAME, PARTDES, ITMT_BALANCE',
      $orderby: 'PARTNAME',
    },
    timeout: 120000,
  });
  return response.data.value || [];
}

async function getPriorityProductBySku(sku) {
  const escaped = String(sku).replace(/'/g, "''");
  const response = await axios.get(`${PRIORITY_BASE_URL}/LOGPART`, {
    auth: {
      username: PRIORITY_USERNAME,
      password: PRIORITY_PAT,
    },
    params: {
      $filter: `SHOWINWEB eq 'Y' and PARTNAME eq '${escaped}'`,
      $select:
        'PARTNAME, PARTDES, VATPRICE, FAMILYDES, ITMT_PARTTYPECODE, ITMT_PARTTYPEDES, ITMT_BALANCE, SPEC1, EXTFILENAME',
      $expand: 'PARTTEXT_SUBFORM,PARTEXTFILE_SUBFORM',
    },
    timeout: 180000,
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
  });
  return (response.data.value || [])[0] || null;
}


async function buildShopifySkuIndex(token) {
  const bySku = new Map();
  let pageInfo = null;
  console.log('🛒 Building Shopify SKU index...');

  do {
    const params = pageInfo
      ? { limit: 250, page_info: pageInfo }
      : { limit: 250 };
    const res = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products.json`,
      { headers: { 'X-Shopify-Access-Token': token }, params }
    );

    for (const product of res.data.products) {
      for (const variant of product.variants || []) {
        if (!variant.sku) continue;
        bySku.set(variant.sku, {
          productId: product.id,
          variantId: variant.id,
          inventoryItemId: variant.inventory_item_id,
        });
      }
    }

    const linkHeader = res.headers.link || '';
    const nextMatch = linkHeader.match(/<[^>]*page_info=([^&>]+)[^>]*>;\s*rel="next"/);
    pageInfo = nextMatch ? nextMatch[1] : null;
  } while (pageInfo);

  console.log(`   ✅ Indexed ${bySku.size} SKUs`);
  return bySku;
}

async function getPrimaryLocationId(token, skuIndex) {
  // Prefer locations API when scope allows it.
  try {
    const res = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/locations.json`,
      { headers: { 'X-Shopify-Access-Token': token } }
    );
    const location = (res.data.locations || []).find((l) => l.active) || res.data.locations?.[0];
    if (location) return location.id;
  } catch (err) {
    console.warn(
      '⚠️ locations.json unavailable — deriving location from inventory_levels.',
      err.response?.data?.error || err.message
    );
  }

  // Fallback: read location_id from any existing inventory item (needs write_inventory / read inventory levels).
  for (const entry of skuIndex.values()) {
    if (!entry.inventoryItemId) continue;
    try {
      const res = await axios.get(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/inventory_levels.json`,
        {
          headers: { 'X-Shopify-Access-Token': token },
          params: { inventory_item_ids: entry.inventoryItemId },
        }
      );
      const level = res.data.inventory_levels?.[0];
      if (level?.location_id) return level.location_id;
    } catch (_) {
      // try next item
    }
  }

  console.warn('⚠️ Could not determine a Shopify location id');
  return null;
}

async function setShopifyInventory(token, inventoryItemId, locationId, quantity) {
  if (!locationId || inventoryItemId == null) return false;
  try {
    await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/inventory_levels/set.json`,
      {
        location_id: locationId,
        inventory_item_id: inventoryItemId,
        available: quantity,
      },
      {
        headers: {
          'X-Shopify-Access-Token': token,
          'Content-Type': 'application/json',
        },
      }
    );
    return true;
  } catch (err) {
    console.warn(
      `   ⚠️ inventory_levels/set failed:`,
      err.response?.data || err.message
    );
    return false;
  }
}

function shopifyImageFilename(src) {
  const parts = (src || '').split('/');
  return parts[parts.length - 1].split('?')[0];
}

/**
 * Build safe Shopify filenames we fully control.
 * Using Priority EXTFILEDES caused duplicates + Shopify renames
 * (parens → _, Hebrew truncated, UUID suffixes) so old extras stayed visible.
 *
 * When PARTEXTFILE_SUBFORM has images, skip EXTFILENAME (often an old
 * warehouse/inventory shot with chalkboard) so only marketing images go live.
 */
function expectedImagesFromPriority(item) {
  const expected = []; // { filename, base64 }
  const seen = new Set();
  const additional = (item.PARTEXTFILE_SUBFORM || []).filter((f) => f?.EXTFILENAME);
  const useMain = Boolean(item.EXTFILENAME) && additional.length === 0;

  if (useMain) {
    const filename = `${item.PARTNAME}.jpg`;
    expected.push({ filename, base64: item.EXTFILENAME });
    seen.add(filename);
  } else if (item.EXTFILENAME && additional.length > 0) {
    console.log(
      `   ⏭️ Skipping Priority main/warehouse image — using ${additional.length} gallery image(s)`
    );
  }

  let idx = 1;
  for (const file of additional) {
    const ext = String(file.SUFFIX || 'jpg').replace(/^\./, '').toLowerCase() || 'jpg';
    let filename = `${item.PARTNAME}_${idx}.${ext}`;
    while (seen.has(filename)) {
      idx += 1;
      filename = `${item.PARTNAME}_${idx}.${ext}`;
    }
    seen.add(filename);
    expected.push({ filename, base64: file.EXTFILENAME });
    idx += 1;
  }

  return expected;
}

async function deleteShopifyImage(token, productId, imageId, filename) {
  try {
    await axios.delete(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products/${productId}/images/${imageId}.json`,
      { headers: { 'X-Shopify-Access-Token': token } }
    );
    console.log(`   🗑️ Removed stale image: ${filename} (id ${imageId})`);
    return true;
  } catch (err) {
    console.error(`   ❌ Failed to delete image ${filename}:`, err.response?.data || err.message);
    return false;
  }
}

async function uploadBase64ImageToShopify(token, base64String, filename, productId) {
  try {
    // Remove data URI prefix if present (e.g. "data:image/jpeg;base64,")
    const base64Data = base64String.replace(/^data:image\/\w+;base64,/, '');

    const response = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products/${productId}/images.json`,
      {
        image: {
          attachment: base64Data,  // Shopify accepts base64 directly!
          filename: filename,
        }
      },
      {
        headers: {
          'X-Shopify-Access-Token': token,
          'Content-Type': 'application/json',
        }
      }
    );

    console.log(`   🖼️ Image uploaded: ${response.data.image.src}`);
    return response.data.image.src;

  } catch (err) {
    console.error('   ❌ Image upload failed:', err.response?.data || err.message);
    return null;
  }
}

/**
 * Make Shopify images match Priority exactly (content + set):
 * Always delete every Shopify product image, then re-upload Priority's
 * current set. Skipping by filename left stale bytes on the CDN when
 * Priority replaced a file but kept the same name.
 */
async function syncProductImages(token, headers, productId, item) {
  let existingImages = [];
  try {
    const imgRes = await axios.get(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products/${productId}/images.json`,
      { headers }
    );
    existingImages = (imgRes.data.images || []).map((img) => ({
      id: img.id,
      filename: shopifyImageFilename(img.src),
    }));
    console.log(
      `   🖼️ Existing Shopify images: ${existingImages.map((i) => i.filename).join(', ') || 'none'}`
    );
  } catch (err) {
    console.error('   ⚠️ Could not fetch existing images:', err.message);
    return;
  }

  const expected = expectedImagesFromPriority(item);
  console.log(
    `   🖼️ Priority images: ${expected.map((e) => e.filename).join(', ') || 'none'}`
  );

  // 1) Clear all current Shopify images for this product
  if (existingImages.length === 0) {
    console.log('   ✅ No existing Shopify images to clear');
  } else {
    console.log(`   🗑️ Replacing ${existingImages.length} Shopify image(s)...`);
    for (const img of existingImages) {
      await deleteShopifyImage(token, productId, img.id, img.filename);
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  // 2) Upload Priority's current images
  if (expected.length === 0) {
    console.log('   ⚠️ Priority has no images for this product');
    return;
  }

  for (let i = 0; i < expected.length; i++) {
    const { filename, base64 } = expected[i];
    console.log(`   🖼️ Uploading image ${i + 1}/${expected.length}: ${filename}`);
    await uploadBase64ImageToShopify(token, base64, filename, productId);
    await new Promise((r) => setTimeout(r, 300));
  }
}

function partText(item) {
  const sub = item.PARTTEXT_SUBFORM;
  if (!sub) return '';
  if (Array.isArray(sub)) return sub[0]?.TEXT || '';
  return sub.TEXT || '';
}

async function syncOneProduct(token, headers, skuIndex, locationId, item, index, total) {
  const qty = item.ITMT_BALANCE != null ? parseInt(item.ITMT_BALANCE, 10) || 0 : 0;
  console.log(`\n📦 [${index}/${total}] ${item.PARTDES} (SKU: ${item.PARTNAME})`);
  console.log(`   💰 Price: ${item.VATPRICE}`);
  console.log(`   📁 Family: ${item.FAMILYDES}`);
  console.log(`   📦 Balance: ${qty}`);
  console.log(`   📝 Description: ${partText(item) || 'none'}`);

  const productPayload = {
    product: {
      title: item.PARTDES || '',
      body_html: (() => {
        const description = partText(item) ? `<p>${partText(item)}</p>` : '';
        const dimensions = item.SPEC1 ? `<p>מידות מוצר: ${item.SPEC1}</p>` : '';
        return `${description}${dimensions}`;
      })(),
      product_type: item.FAMILYDES || item.ITMT_PARTTYPEDES || '',
      tags: [item.FAMILYDES, item.ITMT_PARTTYPEDES].filter(Boolean).join(','),
      variants: [
        {
          sku: item.PARTNAME,
          barcode: item.PARTNAME || '',
          price: item.VATPRICE ? String(item.VATPRICE) : '0.00',
          inventory_management: 'shopify',
          inventory_policy: 'deny',
        },
      ],
      metafields: item.SPEC1
        ? [
            {
              namespace: 'custom',
              key: 'package_size',
              value: item.SPEC1,
              type: 'single_line_text_field',
            },
          ]
        : [],
    },
  };

  let productId = null;
  let inventoryItemId = null;

  try {
    const existing = skuIndex.get(item.PARTNAME);

    if (existing) {
      productPayload.product.variants[0].id = existing.variantId;
      // Fallback path when inventory_levels API is unavailable
      if (!locationId) {
        productPayload.product.variants[0].inventory_quantity = qty;
      }
      const res = await axios.put(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products/${existing.productId}.json`,
        productPayload,
        { headers }
      );
      productId = res.data.product.id;
      inventoryItemId =
        res.data.product.variants?.[0]?.inventory_item_id || existing.inventoryItemId;
      console.log(`   🔄 Updated: ${item.PARTDES} (${productId})`);
    } else {
      productPayload.product.variants[0].inventory_quantity = qty;
      const res = await axios.post(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products.json`,
        productPayload,
        { headers }
      );
      productId = res.data.product.id;
      const variant = res.data.product.variants?.[0];
      inventoryItemId = variant?.inventory_item_id || null;
      if (variant?.sku) {
        skuIndex.set(variant.sku, {
          productId,
          variantId: variant.id,
          inventoryItemId,
        });
      }
      console.log(`   ✅ Created: ${item.PARTDES} (${productId})`);
    }

    if (locationId && inventoryItemId != null) {
      const setOk = await setShopifyInventory(token, inventoryItemId, locationId, qty);
      if (setOk) console.log(`   📦 Inventory set to ${qty}`);
    } else if (!locationId) {
      console.log(`   📦 Inventory requested via product payload: ${qty}`);
    }
  } catch (err) {
    console.error(`   ❌ Failed product upsert: ${item.PARTDES}`);
    console.error('   Status:', err.response?.status);
    console.error('   Error:', JSON.stringify(err.response?.data, null, 2));
  }

  if (productId) {
    await syncProductImages(token, headers, productId, item);
  }
}

async function pushToShopify(token, skuRows) {
  const headers = {
    'X-Shopify-Access-Token': token,
    'Content-Type': 'application/json',
  };

  console.log(`\n🚀 Syncing ${skuRows.length} products to Shopify...\n`);

  const skuIndex = await buildShopifySkuIndex(token);
  const locationId = await getPrimaryLocationId(token, skuIndex);
  console.log(
    locationId
      ? `📍 Inventory location: ${locationId}`
      : '📍 Inventory location: unavailable (using product payload fallback)'
  );

  // QTY_ONLY=1 updates quantities only (skips image sync).
  // IMAGES_ONLY=1 re-uploads images only (skips product field + inventory updates).
  const qtyOnly = process.env.QTY_ONLY === '1';
  const imagesOnly = process.env.IMAGES_ONLY === '1';
  if (qtyOnly) console.log('▶️ QTY_ONLY mode — skipping image sync');
  if (imagesOnly) console.log('▶️ IMAGES_ONLY mode — replacing images only');

  let ok = 0;
  let failed = 0;
  // START_FROM is 1-based product index (e.g. START_FROM=195 resumes after #194)
  const startFrom = Math.max(1, parseInt(process.env.START_FROM || '1', 10) || 1);
  if (startFrom > 1) {
    console.log(`▶️ Resuming from product #${startFrom}`);
  }

  for (let i = startFrom - 1; i < skuRows.length; i++) {
    const sku = skuRows[i].PARTNAME;
    try {
      if (qtyOnly) {
        const existing = skuIndex.get(sku);
        const qty =
          skuRows[i].ITMT_BALANCE != null ? parseInt(skuRows[i].ITMT_BALANCE, 10) || 0 : 0;
        if (!existing?.inventoryItemId) {
          console.warn(`   ⚠️ [${i + 1}/${skuRows.length}] ${sku} missing inventory item`);
          failed++;
          continue;
        }
        if (!locationId) {
          console.warn(`   ⚠️ [${i + 1}/${skuRows.length}] ${sku} no location — cannot set qty`);
          failed++;
          continue;
        }
        const setOk = await setShopifyInventory(
          token,
          existing.inventoryItemId,
          locationId,
          qty
        );
        if (setOk) {
          console.log(`   📦 [${i + 1}/${skuRows.length}] ${sku} → ${qty}`);
          ok++;
        } else {
          failed++;
        }
      } else if (imagesOnly) {
        const existing = skuIndex.get(sku);
        if (!existing?.productId) {
          console.warn(`   ⚠️ [${i + 1}/${skuRows.length}] ${sku} not in Shopify — skip images`);
          failed++;
          continue;
        }
        const item = await getPriorityProductBySku(sku);
        if (!item) {
          console.warn(`   ⚠️ [${i + 1}/${skuRows.length}] ${sku} missing from Priority detail fetch`);
          failed++;
          continue;
        }
        console.log(`\n🖼️ [${i + 1}/${skuRows.length}] ${item.PARTDES || sku} (SKU: ${sku})`);
        await syncProductImages(token, headers, existing.productId, item);
        ok++;
      } else {
        const item = await getPriorityProductBySku(sku);
        if (!item) {
          console.warn(`   ⚠️ [${i + 1}/${skuRows.length}] ${sku} missing from Priority detail fetch`);
          failed++;
          continue;
        }
        await syncOneProduct(token, headers, skuIndex, locationId, item, i + 1, skuRows.length);
        ok++;
      }
    } catch (err) {
      failed++;
      console.error(
        `   ❌ [${i + 1}/${skuRows.length}] ${sku}:`,
        err.response?.status || err.message,
        JSON.stringify(err.response?.data || '').slice(0, 300)
      );
    }
    await new Promise((r) => setTimeout(r, qtyOnly ? 150 : 300));
  }

  console.log(`\n✅ Sync complete! ok=${ok} failed=${failed}`);
}

async function main() {
  try {
    console.log('🔑 Getting Shopify token...');
    const token = await getShopifyToken();

    console.log('📦 Fetching online product SKUs from Priority...');
    const skuRows = await getPriorityProductSkus();
    console.log(`Found ${skuRows.length} online products in Priority`);

    console.log('🚀 Syncing products to Shopify...');
    await pushToShopify(token, skuRows);

    console.log('✅ Sync complete!');
  } catch (err) {
    console.error('❌ Error:', err.message);
    if (err.response?.data) {
      console.error(JSON.stringify(err.response.data).slice(0, 500));
    }
    throw err;
  }
}

// ============================================
// Entry: ONE_SHOT=1 runs once and exits; otherwise cron every 5 minutes
// ============================================
if (process.env.ONE_SHOT === '1') {
  console.log('▶️ One-shot sync starting...');
  main().then(() => process.exit(0)).catch((err) => {
    console.error('❌ Fatal:', err.message);
    process.exit(1);
  });
} else {
  console.log('⏰ Scheduler started - syncing every 5 minutes...');
  main();
  cron.schedule('*/5 * * * *', () => {
    console.log(`🔄 Running scheduled sync at ${new Date().toLocaleString()}`);
    main();
  });
}

