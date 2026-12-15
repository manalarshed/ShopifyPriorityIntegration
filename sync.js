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
  return parts[parts.length - 1].split('?')[0];
}

/** Build the exact image set Priority wants on Shopify for this product. */
function expectedImagesFromPriority(item) {
  const expected = []; // { filename, base64 }

  if (item.EXTFILENAME) {
    expected.push({
      filename: `${item.PARTNAME}.jpg`,
      base64: item.EXTFILENAME,
    });
  }

  for (const file of item.PARTEXTFILE_SUBFORM || []) {
    if (!file.EXTFILENAME) continue;
    const ext = file.SUFFIX || 'jpg';
    expected.push({
      filename: `${item.PARTNAME}_${file.EXTFILEDES}.${ext}`,
      base64: file.EXTFILENAME,
    });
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
 * Make Shopify images match Priority exactly:
 * - upload any Priority image missing in Shopify
 * - delete any Shopify image that Priority no longer has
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
  const expectedFilenames = new Set(expected.map((e) => e.filename));
  console.log(
    `   🖼️ Priority images: ${expected.map((e) => e.filename).join(', ') || 'none'}`
  );

  // 1) Delete Shopify images that are not in Priority anymore
  const stale = existingImages.filter((img) => !expectedFilenames.has(img.filename));
  if (stale.length === 0) {
    console.log('   ✅ No stale Shopify images to remove');
  } else {
    console.log(`   🗑️ Removing ${stale.length} image(s) not present in Priority...`);
    for (const img of stale) {
      await deleteShopifyImage(token, productId, img.id, img.filename);
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  // 2) Upload Priority images that Shopify is missing
  const remainingFilenames = new Set(
    existingImages
      .filter((img) => expectedFilenames.has(img.filename))
      .map((img) => img.filename)
  );

  if (expected.length === 0) {
    console.log('   ⚠️ Priority has no images for this product');
    return;
  }

  for (let i = 0; i < expected.length; i++) {
    const { filename, base64 } = expected[i];
    if (remainingFilenames.has(filename)) {
      console.log(`   ⏭️ Image already exists, skipping: ${filename}`);
      continue;
    }
    console.log(`   🖼️ Uploading image ${i + 1}/${expected.length}: ${filename}`);
    await uploadBase64ImageToShopify(token, base64, filename, productId);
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

