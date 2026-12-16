const axios = require('axios');
const cron = require('node-cron');
const crypto = require('crypto');

require('dotenv').config();

const IMAGE_SUFFIXES = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp']);
const PRIORITY_IMAGE_ALT_PREFIX = 'pimg:';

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

async function getPriorityProducts() {

  const response = await axios.get(
    `${PRIORITY_BASE_URL}/LOGPART`,{
      auth: {
        username: PRIORITY_USERNAME,
        password: PRIORITY_PAT,
      },
      params: {
        '$filter': "SHOWINWEB eq 'Y'",
        '$select': 'PARTNAME, PARTDES, VATPRICE, FAMILYDES, ITMT_PARTTYPECODE, ITMT_PARTTYPEDES, ITMT_BALANCE, SPEC1, EXTFILENAME',
        '$expand': 'PARTTEXT_SUBFORM,PARTEXTFILE_SUBFORM'
       }
    }
  );

  console.log(JSON.stringify(response.data.value, null, 2));
  return response.data.value;
}

async function getShopifyProductBySKU(token, sku) {
  try {
    let page_info = null;
    do {
      const params = { limit: 250, fields: 'id,variants' };
      if (page_info) params.page_info = page_info;

      const res = await axios.get(
        `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products.json`,
        { headers: { 'X-Shopify-Access-Token': token }, params }
      );

      for (const product of res.data.products) {
        for (const variant of product.variants) {
          if (variant.sku === sku) return { productId: product.id, variantId: variant.id };
        }
      }

      // Check for next page
      const linkHeader = res.headers['link'] || '';
      const nextMatch = linkHeader.match(/<[^>]*page_info=([^&>]+)[^>]*>;\s*rel="next"/);
      page_info = nextMatch ? nextMatch[1] : null;

    } while (page_info);

    return null;
  } catch (err) {
    console.error('❌ Error finding product by SKU:', err.message);
    return null;
  }
}

function shopifyImageFilename(src) {
  const parts = (src || '').split('/');
  let name = parts[parts.length - 1].split('?')[0];
  try {
    name = decodeURIComponent(name);
  } catch (_) {
    // keep raw name if decoding fails
  }
  return name;
}

function normalizeBase64(base64String) {
  return String(base64String || '').replace(/^data:image\/\w+;base64,/, '');
}

function imageContentHash(base64String) {
  return crypto
    .createHash('sha256')
    .update(normalizeBase64(base64String))
    .digest('hex')
    .slice(0, 16);
}

function priorityImageAlt(hash) {
  return `${PRIORITY_IMAGE_ALT_PREFIX}${hash}`;
}

function hashFromShopifyAlt(alt) {
  const value = String(alt || '');
  if (!value.startsWith(PRIORITY_IMAGE_ALT_PREFIX)) return null;
  return value.slice(PRIORITY_IMAGE_ALT_PREFIX.length) || null;
}

function sanitizeFilenamePart(value) {
  const cleaned = String(value || '')
    .replace(/[^\w.\-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'file';
}

/** Skip inactive / non-image Priority attachments that should not appear on the store. */
function isActivePriorityImageFile(file) {
  if (!file || !file.EXTFILENAME) return false;
  if (String(file.ACTIVEFLAG || '').toUpperCase() === 'N') return false;
  if (String(file.NOSEND || '').toUpperCase() === 'Y') return false;
  const ext = String(file.SUFFIX || 'jpg').replace(/^\./, '').toLowerCase();
  return IMAGE_SUFFIXES.has(ext);
}

/** Build the exact image set Priority wants on Shopify for this product. */
function expectedImagesFromPriority(item) {
  const expected = []; // { filename, base64, hash, alt }

  if (item.EXTFILENAME) {
    const hash = imageContentHash(item.EXTFILENAME);
    expected.push({
      filename: `${item.PARTNAME}.jpg`,
      base64: item.EXTFILENAME,
      hash,
      alt: priorityImageAlt(hash),
    });
  }

  for (const file of item.PARTEXTFILE_SUBFORM || []) {
    if (!isActivePriorityImageFile(file)) continue;
    const ext = String(file.SUFFIX || 'jpg').replace(/^\./, '').toLowerCase();
    const hash = imageContentHash(file.EXTFILENAME);
    const label = sanitizeFilenamePart(
      file.EXTFILEDES || file.EXTFILENUM || file.NUMBER || 'file'
    );
    expected.push({
      filename: `${item.PARTNAME}_${label}.${ext}`,
      base64: file.EXTFILENAME,
      hash,
      alt: priorityImageAlt(hash),
    });
  }

  // Same binary twice in Priority should only create one Shopify image
  const seen = new Set();
  return expected.filter((image) => {
    if (seen.has(image.hash)) return false;
    seen.add(image.hash);
    return true;
  });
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

async function uploadBase64ImageToShopify(token, base64String, filename, productId, alt) {
  try {
    // Remove data URI prefix if present (e.g. "data:image/jpeg;base64,")
    const base64Data = normalizeBase64(base64String);

    const response = await axios.post(
      `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products/${productId}/images.json`,
      {
        image: {
          attachment: base64Data,  // Shopify accepts base64 directly!
          filename: filename,
          alt: alt || '',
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
 * Make Shopify images match Priority exactly:
 * - ignore inactive Priority attachments
 * - identify images by content hash (stored in image alt)
 * - delete any Shopify image Priority no longer has (including old filename-only leftovers)
 * - upload any Priority image missing in Shopify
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
      alt: img.alt || '',
      hash: hashFromShopifyAlt(img.alt),
    }));
    console.log(
      `   🖼️ Existing Shopify images: ${existingImages.map((i) => i.filename).join(', ') || 'none'}`
    );
  } catch (err) {
    console.error('   ⚠️ Could not fetch existing images:', err.message);
    return;
  }

  const expected = expectedImagesFromPriority(item);
  const expectedHashes = new Set(expected.map((e) => e.hash));
  console.log(
    `   🖼️ Priority images: ${expected.map((e) => e.filename).join(', ') || 'none'}`
  );

  // 1) Keep only Shopify images whose content hash is still in Priority.
  // Legacy images without a pimg: alt are treated as stale so deleted Priority
  // photos (and replaced same-name photos) actually disappear from the store.
  const keptHashes = new Set();
  const stale = [];
  for (const img of existingImages) {
    if (img.hash && expectedHashes.has(img.hash)) {
      keptHashes.add(img.hash);
    } else {
      stale.push(img);
    }
  }

  if (stale.length === 0) {
    console.log('   ✅ No stale Shopify images to remove');
  } else {
    console.log(`   🗑️ Removing ${stale.length} image(s) not present in Priority...`);
    for (const img of stale) {
      await deleteShopifyImage(token, productId, img.id, img.filename);
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  if (expected.length === 0) {
    console.log('   ⚠️ Priority has no images for this product');
    return;
  }

  // 2) Upload Priority images Shopify does not already have (by content hash)
  for (let i = 0; i < expected.length; i++) {
    const { filename, base64, hash, alt } = expected[i];
    if (keptHashes.has(hash)) {
      console.log(`   ⏭️ Image already exists, skipping: ${filename}`);
      continue;
    }
    console.log(`   🖼️ Uploading image ${i + 1}/${expected.length}: ${filename}`);
    const uploaded = await uploadBase64ImageToShopify(
      token,
      base64,
      filename,
      productId,
      alt
    );
    if (uploaded) keptHashes.add(hash);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function pushToShopify(token, products) {
  const headers = {
    'X-Shopify-Access-Token': token,
    'Content-Type': 'application/json',
  };

  console.log(`\n🚀 Syncing ${products.length} products to Shopify...\n`);

  for (const item of products) {
    console.log(`📦 Processing: ${item.PARTDES} (SKU: ${item.PARTNAME})`);
    console.log(`   💰 Price: ${item.VATPRICE}`);
    console.log(`   📁 Family: ${item.FAMILYDES}`);
    console.log(`   📦 Balance: ${item.ITMT_BALANCE}`);
    console.log(`   🌐 ShowInWeb: ${item.SHOWINWEB}`);
    console.log(`   📝 Description: ${item.PARTTEXT_SUBFORM?.TEXT || 'none'}`);

    const productPayload = {
      product: {
        title: item.PARTDES || '',
        // ✅ Insert description from PARTTEXT_SUBFORM
        body_html: (() => {
          const description = item.PARTTEXT_SUBFORM?.TEXT ? `<p>${item.PARTTEXT_SUBFORM.TEXT}</p>` : '';
          const dimensions = item.SPEC1 ? `<p>מידות מוצר: ${item.SPEC1}</p>` : '';
          return `${description}${dimensions}`;
        })(),

        product_type: item.FAMILYDES || item.ITMT_PARTTYPEDES || '',
        tags: [item.FAMILYDES, item.ITMT_PARTTYPEDES].filter(Boolean).join(','),
        variants: [
          {
            sku: item.PARTNAME,
            barcode: item.PARTNAME || '',  // ✅ Barcode = SKU
            price: item.VATPRICE ? String(item.VATPRICE) : '0.00',
            inventory_quantity: item.ITMT_BALANCE ? parseInt(item.ITMT_BALANCE) : 0,
            // ✅ Track inventory if balance > 0
            inventory_management: item.ITMT_BALANCE && parseInt(item.ITMT_BALANCE) > 0 ? 'shopify' : null,
            inventory_policy: 'deny', // stop selling when out of stock
          }
        ],// ✅ Add SPEC1 as metafield
         metafields: item.SPEC1 ? [
           {
             namespace: 'custom',
             key: 'package_size',
             value: item.SPEC1,
             type: 'single_line_text_field',
           }
         ] : [],
      }
    };

    let productId = null;

    try {
      const existing = await getShopifyProductBySKU(token, item.PARTNAME);

      if (existing) {
        // UPDATE
        const res = await axios.put(
          `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products/${existing.productId}.json`,
          productPayload,
          { headers }
        );
        productId = res.data.product.id;
        console.log(`   🔄 Updated: ${item.PARTDES} (${productId})`);
      } else {
        // CREATE
        const res = await axios.post(
          `https://${process.env.SHOPIFY_STORE}/admin/api/2026-04/products.json`,
          productPayload,
          { headers }
        );
        productId = res.data.product.id;
        console.log(`   ✅ Created: ${item.PARTDES} (${productId})`);
      }

    } catch (err) {
      console.error(`   ❌ Failed: ${item.PARTDES}`);
      console.error('   Status:', err.response?.status);
      console.error('   Error:', JSON.stringify(err.response?.data, null, 2));
    }

    if (productId) {
      // Keep Shopify images identical to Priority (add missing + delete removed)
      await syncProductImages(token, headers, productId, item);
    }

    await new Promise(r => setTimeout(r, 500));
  }

  console.log('\n✅ Sync complete!');
}

async function main() {
  try {
    console.log('🔑 Getting Shopify token...');
    const token = await getShopifyToken();

    console.log('📦 Fetching online products from Priority...');
    const products = await getPriorityProducts();
    console.log(`Found ${products.length} online products in Priority`);

    console.log('🚀 Syncing products to Shopify...');
    await pushToShopify(token, products);

    console.log('✅ Sync complete!');
  } catch (err) {
    console.error('❌ Error:', err.message);
  }
}

// ============================================
// CRON - Run every hour automatically
// ============================================
console.log('⏰ Scheduler started - syncing every hour...');
main();
cron.schedule('*/5 * * * *', () => {
  console.log(`🔄 Running scheduled sync at ${new Date().toLocaleString()}`);
  main();
});

