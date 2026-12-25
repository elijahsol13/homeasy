import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { runMigrations } from '../src/database/migrate';
import { captureBrightDataMedia, extractBrightDataPhotos, runBrightDataMediaCycle } from '../src/modules/media/brightdata-hosted-media';
import { stableMediaHash } from '../src/modules/parser/media-identity';
import { mergeKnownFacebookPhotoUrls } from '../src/modules/parser/media-identity';

describe('Bright Data hosted media', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'homeasy-bright-media-'));
  const db = new DatabaseSync(':memory:');
  const url = 'https://scontent.fbcdn.net/photo.jpg';
  let sourceId: number;
  beforeAll(() => {
    runMigrations(db);
    const reg = Number(db.prepare("INSERT INTO source_registry(source_key,source_type,name) VALUES ('fb:test','FACEBOOK_GROUP','Test')").run().lastInsertRowid);
    sourceId = Number(db.prepare("INSERT INTO source_items(source_registry_id,source_type,external_id,group_id,canonical_url,classification) VALUES (?,'FACEBOOK_GROUP','456','123','https://www.facebook.com/groups/123/posts/456/','HOUSING_SUPPLY')").run(reg).lastInsertRowid);
    db.prepare('UPDATE source_items SET media_hash=? WHERE id=?').run(stableMediaHash([url]) ?? null, sourceId);
  });
  afterAll(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

  it('keeps provider photo order and IDs, rejecting unsafe and duplicate attachments', () => {
    expect(extractBrightDataPhotos([{type:'Photo',id:'12',downloadable_url:url}, {type:'Photo',id:'13',downloadable_url:'https://scontent.fbcdn.net/b.jpg'}, {type:'Video',id:'14',url}, {type:'Photo',id:'12',url}, {type:'Photo',id:'15',url:'https://example.com/a.jpg'}])).toEqual([{sourceUrl:url,anchorId:'12'},{sourceUrl:'https://scontent.fbcdn.net/b.jpg',anchorId:'13'}]);
  });

  it('retains the incoming source-bound candidates when known photo URLs are renewed', () => {
    const oldUrl = url + '?token=old';
    const newUrl = url + '?token=new';
    const previous = {photos:[oldUrl],listingExtraction:{price:500}};
    const observed = {photos:[newUrl],hostedMediaCandidates:[{sourceUrl:newUrl,anchorId:'12'}]};
    const merged = mergeKnownFacebookPhotoUrls(previous,observed,true);
    expect(merged?.refreshed).toBe(true);
    expect(merged?.payload).toMatchObject({photos:[newUrl],hostedMediaCandidates:observed.hostedMediaCandidates,listingExtraction:{price:500}});
  });

  it('stores available images once, with source binding and no replacement of an existing gallery', async () => {
    const jpeg = await sharp({create:{width:4,height:4,channels:3,background:'#123456'}}).jpeg().toBuffer();
    const download = jest.fn(async () => jpeg);
    const item = { id:'456',groupId:'123',postUrl:'https://www.facebook.com/groups/123/posts/456/',classification:'HOUSING_SUPPLY',photos:[url],hostedMediaCandidates:[{sourceUrl:url,anchorId:'12'}] };
    expect(await captureBrightDataMedia(db,root,[item],download)).toMatchObject({published:1,failed:0});
    expect(db.prepare('select source_item_id from hosted_media_galleries where is_active=1').get()).toMatchObject({source_item_id:sourceId});
    expect(await captureBrightDataMedia(db,root,[item],download)).toMatchObject({published:0});
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('rejects a mismatched post identity before downloading', async () => {
    const download = jest.fn();
    await captureBrightDataMedia(db,root,[{id:'456',groupId:'123',postUrl:'https://www.facebook.com/groups/123/posts/999/',classification:'HOUSING_SUPPLY',hostedMediaCandidates:[{sourceUrl:url,anchorId:'12'}]}],download);
    expect(download).not.toHaveBeenCalled();
  });

  it('accepts a numeric provider group id when the Facebook group URL uses its slug', async () => {
    db.prepare("UPDATE source_items SET canonical_url='https://www.facebook.com/groups/examplegroup/posts/456/' WHERE id=?").run(sourceId);
    db.prepare("UPDATE source_registry SET url='https://www.facebook.com/groups/examplegroup/' WHERE source_key='fb:test'").run();
    db.prepare('UPDATE hosted_media_galleries SET is_active=0 WHERE source_item_id=?').run(sourceId);
    const jpeg = await sharp({create:{width:4,height:4,channels:3,background:'#123456'}}).jpeg().toBuffer();
    const result = await captureBrightDataMedia(db,root,[{id:'456',groupId:'123',groupUrl:'https://www.facebook.com/groups/examplegroup/',postUrl:'https://www.facebook.com/groups/examplegroup/posts/456/',classification:'HOUSING_SUPPLY',photos:[url],hostedMediaCandidates:[{sourceUrl:url,anchorId:'12'}]}],async()=>jpeg);
    expect(result.published).toBe(1);
  });

  it('keeps available photos when another download fails and does not publish a stale source', async () => {
    const reg = db.prepare("SELECT id FROM source_registry WHERE source_key='fb:test'").get() as {id:number};
    const id = Number(db.prepare("INSERT INTO source_items(source_registry_id,source_type,external_id,group_id,canonical_url,classification,media_hash) VALUES (?,'FACEBOOK_GROUP','457','123','https://www.facebook.com/groups/123/posts/457/','HOUSING_SUPPLY','before')").run(reg.id).lastInsertRowid);
    const jpeg = await sharp({create:{width:4,height:4,channels:3,background:'#123456'}}).jpeg().toBuffer();
    const item = {id:'457',groupId:'123',postUrl:'https://www.facebook.com/groups/123/posts/457/',classification:'HOUSING_SUPPLY',photos:[url,'https://scontent.fbcdn.net/b.jpg'],hostedMediaCandidates:[{sourceUrl:url,anchorId:'12'},{sourceUrl:'https://scontent.fbcdn.net/b.jpg',anchorId:'13'}]};
    db.prepare('UPDATE source_items SET media_hash=? WHERE id=?').run(stableMediaHash(item.photos) ?? null, id);
    const stale = await captureBrightDataMedia(db,root,[item],async () => { db.prepare("UPDATE source_items SET media_hash='after' WHERE id=?").run(id); return jpeg; });
    expect(stale.published).toBe(0);
    db.prepare('UPDATE source_items SET media_hash=? WHERE id=?').run(stableMediaHash(item.photos) ?? null, id);
    const partial = await captureBrightDataMedia(db,root,[item],async value => { if (value.endsWith('/b.jpg')) throw new Error('403'); return jpeg; });
    expect(partial).toEqual({published:1,failed:1});
    expect(db.prepare('SELECT count(*) AS n FROM hosted_media_gallery_photos p JOIN hosted_media_galleries g ON g.id=p.gallery_id WHERE g.source_item_id=? AND g.is_active=1').get(id)).toMatchObject({n:1});
  });

  it('retries a failed photo independently using persisted source data and does not recollect', async () => {
    const statePath = path.join(root,'retry.sqlite');
    let queue = new DatabaseSync(statePath);
    const reg = db.prepare("SELECT id FROM source_registry WHERE source_key='fb:test'").get() as {id:number};
    const item = {id:'458',groupId:'123',postUrl:'https://www.facebook.com/groups/123/posts/458/',classification:'HOUSING_SUPPLY',photos:[url],hostedMediaCandidates:[{sourceUrl:url,anchorId:'12'}]};
    const id = Number(db.prepare("INSERT INTO source_items(source_registry_id,source_type,external_id,group_id,canonical_url,classification,media_hash,raw_payload_json) VALUES (?,'FACEBOOK_GROUP','458','123',?,'HOUSING_SUPPLY',?,?)").run(reg.id,item.postUrl,stableMediaHash(item.photos) ?? null,JSON.stringify(item)).lastInsertRowid);
    const jpeg = await sharp({create:{width:4,height:4,channels:3,background:'#123456'}}).jpeg().toBuffer();
    try {
      await runBrightDataMediaCycle(db,queue,root,1000,async()=>{ throw new Error('timeout'); });
      expect(db.prepare('SELECT count(*) AS n FROM hosted_media_galleries WHERE source_item_id=?').get(id)).toMatchObject({n:0});
      queue.close();
      queue = new DatabaseSync(statePath);
      await runBrightDataMediaCycle(db,queue,root,1000+3600000,async()=>jpeg);
      expect(db.prepare('SELECT count(*) AS n FROM hosted_media_galleries WHERE source_item_id=? AND is_active=1').get(id)).toMatchObject({n:1});
    } finally { queue.close(); }
  });

  it('uses database identity with a legacy live-adapter payload and fences payload changes during download', async () => {
    const state = new DatabaseSync(':memory:');
    const reg = db.prepare("SELECT id FROM source_registry WHERE source_key='fb:test'").get() as {id:number};
    const payload = {listing:{photos:[url]},hostedMediaCandidates:[{sourceUrl:url,anchorId:'12'}]};
    const id = Number(db.prepare("INSERT INTO source_items(source_registry_id,source_type,external_id,group_id,canonical_url,classification,media_hash,raw_payload_json) VALUES (?,'FACEBOOK_GROUP','459','123','https://www.facebook.com/groups/123/posts/459/','HOUSING_SUPPLY',?,?)").run(reg.id,stableMediaHash([url]) ?? null,JSON.stringify(payload)).lastInsertRowid);
    const jpeg = await sharp({create:{width:4,height:4,channels:3,background:'#123456'}}).jpeg().toBuffer();
    try {
      await runBrightDataMediaCycle(db,state,root,1000,async()=>{db.prepare('UPDATE source_items SET raw_payload_json=? WHERE id=?').run(JSON.stringify({...payload, hostedMediaCandidates:[{sourceUrl:url,anchorId:'99'}]}),id); return jpeg;});
      expect(db.prepare('SELECT count(*) AS n FROM hosted_media_galleries WHERE source_item_id=?').get(id)).toMatchObject({n:0});
      await runBrightDataMediaCycle(db,state,root,2000,async()=>jpeg);
      expect(db.prepare('SELECT p.anchor_id FROM hosted_media_gallery_photos p JOIN hosted_media_galleries g ON g.id=p.gallery_id WHERE g.source_item_id=?').get(id)).toMatchObject({anchor_id:'99'});
    } finally { state.close(); }
  });
});
