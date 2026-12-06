import sharp from 'sharp';
import type { Page } from 'playwright';
import { parseVerifiedPostGallery, convertGalleryPhoto, captureFacebookPostMedia, selectMediaCaptureRequests, automaticMediaCaptureRequest } from '../src/modules/parser/facebook-gallery-media';
import { mergeStoryPhotoEvidence } from '../src/modules/parser/facebook-story-media';

const postUrl = 'https://www.facebook.com/groups/123/posts/1001/';
const article = (images: string, href = '/groups/123/posts/1001/') =>
  `<div role="article"><a href="${href}">Post</a>${images}</div>`;
const photo = (id: string) => `<a href="/photo/?fbid=${id}"><img src="https://scontent.xx.fbcdn.net/${id}.jpg"></a>`;

const media = (id: string, type = 'Photo', url = `https://scontent.xx.fbcdn.net/${id}.jpg`) => ({
  __typename: type, id, image: { uri: url },
});
const story = (nodes: ReturnType<typeof media>[], count = nodes.length, url = postUrl, id = '1001') => ({
  __typename: 'Story', post_id: id, url,
  actor: { profile_picture: { uri: 'https://scontent.xx.fbcdn.net/avatar.jpg' } },
  comet_sections: { content: { story: { attachments: [{ styles: { attachment: {
    media: nodes[0], all_subattachments: { count, nodes: nodes.map(media => ({ media })) },
  } } }] } } },
});
const embedded = (...stories: unknown[]) => `<script type="application/json">${JSON.stringify({ stories })}</script>`;

const marketplaceBinding = { targetId: '501', productId: '601' };
const marketplaceStory = (nodes: ReturnType<typeof media>[], count: number, productId = '601', targetId = '501') => {
  const result = story(nodes, count);
  const attachment = result.comet_sections.content.story.attachments[0].styles.attachment;
  Object.assign(attachment, { target: { __typename: 'GroupCommerceProductItem', id: targetId, product_item: { id: productId } } });
  return result;
};
const marketplaceUrl = 'https://www.facebook.com/marketplace/item/601/';
const marketplacePage = (photos: ReturnType<typeof media>[], targetId = '501', productId = '601') => embedded(
  { viewer: { marketplace_product_details_page: { target: {
    __typename: 'GroupCommerceProductItem', id: targetId, listing_photos: photos,
  } } } },
  { viewer: { marketplace_product_details_page: { target: {
    __typename: 'GroupCommerceProductItem', id: targetId, product_item: { id: productId },
  } } } },
  { marketplace_home_feed: { listing_photos: [media('999')] } },
);
const galleryBrowser = (source: string, details: string) => {
  let url = postUrl;
  const navigations: string[] = [];
  const page = {
    goto: async (next: string) => { url = next; navigations.push(next); return { status: () => 200 }; },
    url: () => url,
    title: async () => 'Facebook',
    locator: () => ({ innerText: async () => '' }),
    content: async () => url === marketplaceUrl ? details : source,
    waitForTimeout: async () => {},
  } as unknown as Page;
  return { page, navigations };
};

describe('source-bound Facebook gallery', () => {
  it('rejects empty, partial, wrong post and duplicate photo anchors', () => {
    expect(parseVerifiedPostGallery(article(''), postUrl, 2)).toBeNull();
    expect(parseVerifiedPostGallery(article(photo('1')), postUrl, 2)).toBeNull();
    expect(parseVerifiedPostGallery(article(photo('1') + photo('2'), '/groups/123/posts/9999/'), postUrl, 2)).toBeNull();
    expect(parseVerifiedPostGallery(article(photo('1') + photo('1')), postUrl, 2)).toBeNull();
  });

  it('does not attribute unrelated article photos to the requested post via query-only links', () => {
    const unrelated = `<div role="article"><a href="?__cft__=unrelated">Other post</a>`
      + `<a href="/photo/?fbid=77&set=pcb.9999"><img src="https://scontent.xx.fbcdn.net/77.jpg"></a>`
      + `<a href="/photo/?fbid=88&set=pcb.9999"><img src="https://scontent.xx.fbcdn.net/88.jpg"></a>`
      + `</div>`;
    expect(parseVerifiedPostGallery(unrelated, postUrl, 2)).toBeNull();
    expect(parseVerifiedPostGallery(article(photo('77') + photo('88'), '#'), postUrl, 2)).toBeNull();
  });

  it('preserves exactly the verified structured photo order', () => {
    expect(parseVerifiedPostGallery(embedded(story([media('2'), media('1')])), postUrl, 2)).toEqual([
      { anchorId: '2', sourceUrl: 'https://scontent.xx.fbcdn.net/2.jpg' },
      { anchorId: '1', sourceUrl: 'https://scontent.xx.fbcdn.net/1.jpg' },
    ]);
  });

  it('requires exact structured Story and deduplicates Photo IDs in album order', () => {
    const html = embedded(story([media('2'), media('1'), media('2')], 2), story([media('77')], 1, postUrl.replace('1001', '9999'), '9999'));
    expect(parseVerifiedPostGallery(html, postUrl, 2)).toEqual([
      { anchorId: '2', sourceUrl: 'https://scontent.xx.fbcdn.net/2.jpg' },
      { anchorId: '1', sourceUrl: 'https://scontent.xx.fbcdn.net/1.jpg' },
    ]);
  });

  it('rejects unproven DOM galleries, wrong group, partial albums, non-Photo media and unsafe URLs', () => {
    expect(parseVerifiedPostGallery(article(photo('1')), postUrl, 1)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(story([media('1')], 1, postUrl.replace('/123/', '/999/'))), postUrl, 1)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(story([media('1')], 3)), postUrl, 1)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(story([media('1', 'Video')])), postUrl, 1)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(story([media('1', 'Photo', 'https://fbcdn.net.example.org/a.jpg')])), postUrl, 1)).toBeNull();
    expect(parseVerifiedPostGallery(embedded({ ...story([], 0), shared_story: story([media('1')]) }), postUrl, 1)).toBeNull();
  });

  it('accepts an explicitly authorized partial album only when all visible Photo IDs are valid', () => {
    expect(parseVerifiedPostGallery(embedded(story([media('1'), media('2')], 9)), postUrl, 2, true)?.map(p => p.anchorId)).toEqual(['1', '2']);
    expect(parseVerifiedPostGallery(embedded(story([media('1'), media('2', 'Video')], 9)), postUrl, 1, true)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(story([media('1')], 0)), postUrl, 1, true)).toBeNull();
  });

  it('rejects conflicting declarations even when another fragment claims a complete album', () => {
    const complete = story([media('1'), media('2')], 2);
    const partial = story([media('1'), media('2')], 9);
    expect(parseVerifiedPostGallery(embedded(complete, partial), postUrl, 2)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(partial, complete), postUrl, 2, true)).toBeNull();
  });

  it('reconciles conflicting permalink fragments even without a numeric Story ID', () => {
    const complete = story([media('1'), media('2')], 2);
    const conflicting = { ...story([media('1'), media('2')], 3), post_id: undefined, id: 'opaque-story-id' };
    expect(parseVerifiedPostGallery(embedded(complete, conflicting), postUrl, 2)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(conflicting, complete), postUrl, 2, true)).toBeNull();
    expect(parseVerifiedPostGallery(embedded({ ...complete, post_id: undefined, id: 'opaque-story-id' }), postUrl, 2)).toBeNull();
    expect(parseVerifiedPostGallery(embedded(complete, { ...complete, post_id: '9999' }), postUrl, 2)).toBeNull();
  });

  it('counts repeated standalone photo attachments once', () => {
    const repeated = {
      ...story([media('1')]),
      comet_sections: { content: { story: { attachments: [1, 2].map(() => ({ styles: { attachment: { media: media('1') } } })) } } },
    };
    expect(parseVerifiedPostGallery(embedded(repeated), postUrl, 1)?.map(photo => photo.anchorId)).toEqual(['1']);
  });

  it('rejects contradictory group links on the same Story', () => {
    const conflicting = { ...story([media('1')]), shareable: { url: postUrl.replace('/123/', '/999/') } };
    expect(parseVerifiedPostGallery(embedded(conflicting), postUrl, 1)).toBeNull();
  });

  it('accepts established group aliases and rejects unknown aliases', () => {
    const slug = postUrl.replace('/123/', '/siemreaprealestate/');
    const numeric = slug.replace('/siemreaprealestate/', '/307238336046867/');
    expect(parseVerifiedPostGallery(embedded(story([media('1')], 1, numeric)), slug, 1)?.map(p => p.anchorId)).toEqual(['1']);
    expect(parseVerifiedPostGallery(embedded(story([media('1')], 1, numeric)), postUrl, 1)).toBeNull();
    expect(selectMediaCaptureRequests([{ source_url: numeric, photos: [] }], [{ postUrl: slug, expectedCount: 1 }])).toEqual([{ postUrl: slug, expectedCount: 1 }]);
  });

  it('creates automatic requests only for complete structured evidence bound to a numeric post', () => {
    const photos = [{ anchorId: '1', sourceUrl: 'https://scontent.xx.fbcdn.net/1.jpg' }];
    const evidence = { status: 'complete' as const, declaredCount: 1, photos };
    expect(automaticMediaCaptureRequest(postUrl, '1001', evidence)).toEqual({ postUrl, expectedCount: 1, expectedPhotoIds: ['1'] });
    expect(automaticMediaCaptureRequest(postUrl, '9999', evidence)).toBeNull();
    expect(automaticMediaCaptureRequest(postUrl, '1001', { ...evidence, status: 'partial', declaredCount: 2 })).toBeNull();
    expect(automaticMediaCaptureRequest(postUrl, '1001', { ...evidence, status: 'invalid' })).toBeNull();
  });

  it('creates a complete-gallery request from a source-bound Marketplace preview', () => {
    const evidence = mergeStoryPhotoEvidence([marketplaceStory([media('1'), media('2')], 3)]);
    expect(automaticMediaCaptureRequest(postUrl, '1001', evidence)).toEqual({
      postUrl, expectedCount: 3, expectedPhotoIds: ['1', '2'], marketplace: marketplaceBinding,
    });
  });

  it('rejects conflicting Marketplace bindings across fragments of the same post', () => {
    const evidence = mergeStoryPhotoEvidence([
      marketplaceStory([media('1'), media('2')], 3),
      marketplaceStory([media('1'), media('2')], 3, '602'),
    ]);
    expect(automaticMediaCaptureRequest(postUrl, '1001', evidence)).toBeNull();
  });

  it('captures the entire Marketplace gallery only after matching the post, product and ordered preview', async () => {
    const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#224466' } }).jpeg().toBuffer();
    const fetcher = jest.fn(async () => new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    const { page, navigations } = galleryBrowser(
      embedded(marketplaceStory([media('1'), media('2')], 3)),
      marketplacePage([media('1'), media('2'), media('3')]),
    );
    const batch = await captureFacebookPostMedia(page, postUrl, 3, fetcher as typeof fetch, false, '123', ['1', '2'], marketplaceBinding);
    expect(navigations).toEqual([marketplaceUrl]);
    expect(batch?.photos.map(photo => photo.anchorId)).toEqual(['1', '2', '3']);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['wrong target', marketplacePage([media('1'), media('2'), media('3')], '502')],
    ['wrong product', marketplacePage([media('1'), media('2'), media('3')], '501', '602')],
    ['missing photos', marketplacePage([media('1'), media('2')])],
    ['wrong order', marketplacePage([media('2'), media('1'), media('3')])],
    ['duplicate', marketplacePage([media('1'), media('2'), media('2')])],
    ['non-Photo', marketplacePage([media('1'), media('2'), media('3', 'Video')])],
    ['untrusted URL', marketplacePage([media('1'), media('2'), media('3', 'Photo', 'https://example.org/3.jpg')])],
    ['unrelated collection', embedded({ listing_photos: [media('1'), media('2'), media('3')] })],
  ])('rejects a Marketplace gallery with %s without downloading any images', async (_label, details) => {
    const { page, navigations } = galleryBrowser(embedded(marketplaceStory([media('1'), media('2')], 3)), details);
    const fetcher = jest.fn();
    const batch = await captureFacebookPostMedia(page, postUrl, 3, fetcher as typeof fetch, false, '123', ['1', '2'], marketplaceBinding);
    expect(navigations).toEqual([marketplaceUrl]);
    expect(batch).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('does not open Marketplace when the source post identifies a different product', async () => {
    const { page, navigations } = galleryBrowser(embedded(marketplaceStory([media('1'), media('2')], 3, '602')),
      marketplacePage([media('1'), media('2'), media('3')]));
    const fetcher = jest.fn();
    expect(await captureFacebookPostMedia(page, postUrl, 3, fetcher as typeof fetch, false, '123', ['1', '2'], marketplaceBinding)).toBeNull();
    expect(navigations).not.toContain(marketplaceUrl);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('requires the same ordered source IDs as the feed and preserves the persisted group key', async () => {
    const slug = postUrl.replace('/123/', '/siemreaprealestate/');
    const numeric = slug.replace('/siemreaprealestate/', '/307238336046867/');
    const ready = embedded(story([media('1')], 1, numeric));
    const page = { goto: async () => {}, url: () => numeric, content: async () => ready,
      waitForTimeout: async () => {} } as unknown as Page;
    const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#224466' } }).jpeg().toBuffer();
    const fetcher = jest.fn(async () => new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg' } }));
    expect(await captureFacebookPostMedia(page, slug, 1, fetcher as typeof fetch, false, '307238336046867', ['9'])).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    const batch = await captureFacebookPostMedia(page, numeric, 1, fetcher as typeof fetch, false, 'siemreaprealestate', ['1']);
    expect(batch?.groupId).toBe('siemreaprealestate');
    expect(batch?.photos.map(photo => photo.anchorId)).toEqual(['1']);
  });

  it('converts to bounded WebP derivatives without source metadata', async () => {
    const jpeg = await sharp({ create: { width: 1800, height: 900, channels: 3, background: '#112233' } })
      .withMetadata({ exif: { IFD0: { Copyright: 'private-marker' } } }).jpeg().toBuffer();
    const result = await convertGalleryPhoto(jpeg);
    const full = await sharp(result.full).metadata();
    const thumb = await sharp(result.thumb).metadata();
    expect(full.format).toBe('webp');
    expect(full.width).toBe(1600);
    expect(thumb.width).toBe(400);
    expect(full.exif).toBeUndefined();
    expect(thumb.exif).toBeUndefined();
  });

  it('waits for the same complete post gallery twice and prepares a bounded upload', async () => {
    const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#224466' } }).jpeg().toBuffer();
    const ready = embedded(story([media('1'), media('2')]));
    const snapshots = [article(''), ready, ready];
    const page = {
      goto: async () => {}, url: () => postUrl,
      content: async () => snapshots.shift() ?? ready,
      waitForTimeout: async () => {},
    } as unknown as Page;
    const fetcher = async () => new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    const batch = await captureFacebookPostMedia(page, postUrl, 2, fetcher as typeof fetch);
    expect(batch?.photos.map((item) => item.anchorId)).toEqual(['1', '2']);
    expect(batch?.photos.every((item) => item.fullBase64.length > 0 && item.thumbBase64.length > 0)).toBe(true);
  });

  it('retries a post navigation once when Facebook renders no gallery on the first visit', async () => {
    const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#224466' } }).jpeg().toBuffer();
    const ready = embedded(story([media('1'), media('2')]));
    let navigations = 0;
    const page = {
      goto: async () => { navigations += 1; },
      url: () => navigations ? postUrl : 'about:blank',
      content: async () => navigations === 1 ? article('') : ready,
      waitForTimeout: async () => {},
    } as unknown as Page;
    const fetcher = async () => new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg' } });

    const batch = await captureFacebookPostMedia(page, postUrl, 2, fetcher as typeof fetch);

    expect(navigations).toBe(2);
    expect(batch?.photos.map((item) => item.anchorId)).toEqual(['1', '2']);
  });

  it('uses an already verified post without needlessly navigating again', async () => {
    const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#224466' } }).jpeg().toBuffer();
    const ready = embedded(story([media('1')]));
    const page = {
      goto: async () => { throw new Error('Unexpected navigation'); },
      url: () => postUrl,
      content: async () => ready,
      waitForTimeout: async () => {},
    } as unknown as Page;
    const fetcher = async () => new Response(image, { status: 200, headers: { 'content-type': 'image/jpeg' } });

    const batch = await captureFacebookPostMedia(page, postUrl, 1, fetcher as typeof fetch);

    expect(batch?.photos.map((item) => item.anchorId)).toEqual(['1']);
  });

  it('only selects explicitly requested posts present in the ingested group batch', () => {
    const listings = [{ source_url: postUrl, facebook_post_id: '1001', photos: [] }];
    const requests = [
      { postUrl, expectedCount: 2 },
      { postUrl: 'https://www.facebook.com/groups/123/posts/9999/', expectedCount: 2 },
      { postUrl: 'https://www.facebook.com/groups/999/posts/1001/', expectedCount: 2 },
      { postUrl, expectedCount: 0 },
    ];
    expect(selectMediaCaptureRequests(listings, requests)).toEqual([{ postUrl, expectedCount: 2 }]);
  });
});
