// Posts a photo + caption to the bar's Facebook Page and linked Instagram
// Business account via the Meta Graph API. Instagram's API requires the
// image be reachable at a public URL (no direct binary upload), so callers
// pass a URL the app is already serving rather than a file.

const axios = require('axios');

const GRAPH_API_BASE = 'https://graph.facebook.com/v21.0';

async function postToFacebook(imageUrl, caption) {
  const { data } = await axios.post(`${GRAPH_API_BASE}/${process.env.FB_PAGE_ID}/photos`, null, {
    params: {
      url: imageUrl,
      caption,
      access_token: process.env.FB_PAGE_ACCESS_TOKEN,
    },
  });
  // Log Facebook's reply (ids only, never the token) so a "posted but I can't
  // see it" report can be traced to a specific post.
  console.log(`[social] Facebook accepted photo: id=${data.id} post_id=${data.post_id || 'none'}`);
  return data.post_id || data.id;
}

// Several photos = one Facebook post with a photo grid: each photo is first
// uploaded unpublished, then a single feed post attaches them all.
async function postToFacebookMulti(imageUrls, caption) {
  const token = process.env.FB_PAGE_ACCESS_TOKEN;
  const pageId = process.env.FB_PAGE_ID;
  const photoIds = [];
  for (const url of imageUrls) {
    const { data } = await axios.post(`${GRAPH_API_BASE}/${pageId}/photos`, null, {
      params: { url, published: false, access_token: token },
    });
    photoIds.push(data.id);
  }
  const params = { message: caption, access_token: token };
  photoIds.forEach((id, i) => { params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id }); });
  const { data } = await axios.post(`${GRAPH_API_BASE}/${pageId}/feed`, null, { params });
  console.log(`[social] Facebook accepted ${photoIds.length}-photo post: id=${data.id}`);
  return data.id;
}

async function postToInstagram(imageUrl, caption) {
  const igUserId = process.env.IG_BUSINESS_ACCOUNT_ID;
  const accessToken = process.env.FB_PAGE_ACCESS_TOKEN;

  const container = await axios.post(`${GRAPH_API_BASE}/${igUserId}/media`, null, {
    params: { image_url: imageUrl, caption, access_token: accessToken },
  });

  // Instagram downloads and processes the photo after this call returns.
  // Publishing before it finishes fails with "Media ID is not available", so
  // wait for it first (this was Duck & Dive's failure on its small server).
  await waitForInstagramContainer(container.data.id, accessToken);
  const publish = await publishInstagramContainer(igUserId, container.data.id, accessToken);

  console.log(`[social] Instagram published: media_id=${publish.data.id}`);
  return publish.data.id;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Instagram builds a carousel container asynchronously; publishing before it
// reads FINISHED fails. Poll briefly (up to ~50s).
async function waitForInstagramContainer(containerId, accessToken) {
  for (let i = 0; i < 25; i++) {
    const { data } = await axios.get(`${GRAPH_API_BASE}/${containerId}`, {
      params: { fields: 'status_code', access_token: accessToken },
    });
    if (data.status_code === 'FINISHED') return;
    if (data.status_code === 'ERROR' || data.status_code === 'EXPIRED') {
      throw new Error(`Instagram could not process the photos (${data.status_code})`);
    }
    await sleep(2000);
  }
  throw new Error('Instagram took too long to process the photos');
}

// Publishes a ready container. Instagram can still answer "Media ID is not
// available" (error code 9007) a moment after reporting FINISHED, so a few
// short retries cover that gap.
async function publishInstagramContainer(igUserId, creationId, accessToken) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await axios.post(`${GRAPH_API_BASE}/${igUserId}/media_publish`, null, {
        params: { creation_id: creationId, access_token: accessToken },
      });
    } catch (err) {
      const e = err.response?.data?.error;
      const notReady = e && (e.code === 9007 || e.error_subcode === 2207027 || /not available/i.test(e.message || ''));
      console.log(`[social] Instagram publish attempt ${attempt} failed: code=${e?.code} subcode=${e?.error_subcode} ${e?.message || err.message}`);
      if (!notReady || attempt >= 5) throw err;
      await sleep(3000);
    }
  }
}

// Several photos = an Instagram carousel (2-10 images).
async function postToInstagramCarousel(imageUrls, caption) {
  const igUserId = process.env.IG_BUSINESS_ACCOUNT_ID;
  const accessToken = process.env.FB_PAGE_ACCESS_TOKEN;

  const childIds = [];
  for (const url of imageUrls) {
    const child = await axios.post(`${GRAPH_API_BASE}/${igUserId}/media`, null, {
      params: { image_url: url, is_carousel_item: true, access_token: accessToken },
    });
    childIds.push(child.data.id);
  }

  const carousel = await axios.post(`${GRAPH_API_BASE}/${igUserId}/media`, null, {
    params: { media_type: 'CAROUSEL', children: childIds.join(','), caption, access_token: accessToken },
  });
  await waitForInstagramContainer(carousel.data.id, accessToken);

  const publish = await publishInstagramContainer(igUserId, carousel.data.id, accessToken);

  console.log(`[social] Instagram published ${childIds.length}-photo carousel: media_id=${publish.data.id}`);
  return publish.data.id;
}

// Posts to both platforms independently — one failing doesn't block the other.
// Returns { facebook: { success, id? , error? }, instagram: { success, id?, error? } }
// instagramUrls (optional) are same-order copies sized for Instagram's aspect-ratio limits; Facebook always gets imageUrls.
async function postPhotos(imageUrls, caption, { instagramUrls } = {}) {
  const igUrls = instagramUrls && instagramUrls.length === imageUrls.length ? instagramUrls : imageUrls;
  const multi = imageUrls.length > 1;
  if (process.env.SOCIAL_DRY_RUN === 'true') {
    console.log(`[DRY RUN] Would post to Facebook + Instagram:\n${caption}\nImages (${imageUrls.length}): ${imageUrls.join(', ')}`);
    return {
      facebook: { success: true, id: 'dry-run' },
      instagram: { success: true, id: 'dry-run' },
    };
  }

  // A venue whose Instagram isn't linked yet leaves IG_BUSINESS_ACCOUNT_ID
  // unset: Facebook still posts, and Instagram is reported as skipped rather
  // than as a failed API call.
  const instagramReady = !!process.env.IG_BUSINESS_ACCOUNT_ID;

  const [facebook, instagram] = await Promise.all([
    (multi ? postToFacebookMulti(imageUrls, caption) : postToFacebook(imageUrls[0], caption))
      .then((id) => ({ success: true, id }))
      .catch((err) => ({ success: false, error: err.response?.data?.error?.message || err.message })),
    instagramReady
      ? (multi ? postToInstagramCarousel(igUrls, caption) : postToInstagram(igUrls[0], caption))
        .then((id) => ({ success: true, id }))
        .catch((err) => ({ success: false, error: err.response?.data?.error?.message || err.message }))
      : Promise.resolve({ success: false, skipped: true }),
  ]);

  const describe = (r) => (r.success ? `ok id=${r.id}` : r.skipped ? 'skipped (not connected)' : `FAILED: ${r.error}`);
  console.log(`[social] Post result — Facebook: ${describe(facebook)} | Instagram: ${describe(instagram)}`);

  return { facebook, instagram };
}

// One photo is the original path; callers can still pass a single URL.
const postPhoto = (imageUrl, caption) => postPhotos([imageUrl], caption);

module.exports = { postPhoto, postPhotos };
