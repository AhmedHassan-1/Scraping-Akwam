const assert = require('node:assert/strict');
const { SearchPageParser } = require('../dist/infrastructure/scraping/parsers/search-page.parser');
const { MediaDetailsParser } = require('../dist/infrastructure/scraping/parsers/media-details.parser');
const { DownloadLinksParser } = require('../dist/infrastructure/scraping/parsers/download-links.parser');
const { MediaSourceSearchService } = require('../dist/infrastructure/scraping/media-source-search.service');
const { MediaPlaybackResolverService } = require('../dist/infrastructure/scraping/media-playback-resolver.service');
const { MediaSourceStreamService } = require('../dist/infrastructure/scraping/media-stream.service');
const {
  fetchMoovAndFtyp,
  buildMp4SegmentPlan,
  buildMediaSegment,
} = require('../dist/infrastructure/scraping/mp4-fragmenter');
const { MediaHlsService } = require('../dist/infrastructure/scraping/media-hls.service');

const origin = 'https://m.myseed.tv';
const seriesUrl = `${origin}/selary/%D9%85%D8%B3%D9%84%D8%B3%D9%84-%D9%83%D9%88%D9%81%D9%8A%D8%AF-25/`;
const episodeUrl = `${origin}/%D9%85%D8%B3%D9%84%D8%B3%D9%84-%D9%83%D9%88%D9%81%D9%8A%D8%AF-25-%D8%A7%D9%84%D8%AD%D9%84%D9%82%D8%A9-1-%D8%A7%D9%84%D8%A7%D9%88%D9%84%D9%89/`;
const watchUrl = `${episodeUrl}watch/`;

function html(value) {
  return Buffer.from(value, 'utf8');
}

async function main() {
  const searchHtml = html(`
    <main>
      <article class="movie-card">
        <a href="/selary/%D9%85%D8%B3%D9%84%D8%B3%D9%84-%D9%83%D9%88%D9%81%D9%8A%D8%AF-25/">
          <img data-src="/covers/covid25.webp" alt="مسلسل كوفيد 25">
          <h2>مسلسل كوفيد 25</h2>
        </a>
      </article>
      <article class="episode-item">
        <a href="/%D9%85%D8%B3%D9%84%D8%B3%D9%84-%D9%83%D9%88%D9%81%D9%8A%D8%AF-25-%D8%A7%D9%84%D8%AD%D9%84%D9%82%D8%A9-1/">
          <img src="/covers/covid25-episode.webp" alt="الحلقة 1">
          <h2>مسلسل كوفيد 25 الحلقة 1</h2>
        </a>
      </article>
    </main>`);

  const candidates = SearchPageParser.parse(searchHtml, origin);
  assert.equal(candidates.length, 2, 'search parser extracts two distinct media cards');
  assert.equal(candidates[0].kind, 'series', '/selary/ links are classified as series');
  assert.equal(candidates[0].image, `${origin}/covers/covid25.webp`, 'lazy-loaded poster URL is resolved');
  assert.equal(candidates[1].kind, 'episode', 'Arabic episode title is classified as an episode');

  const typedCandidates = SearchPageParser.parse(searchHtml, origin, 'episodes');
  assert(typedCandidates.every((item) => item.kind === 'episode'), 'episode tab labels results as episodes');

  const myseedSearchHtml = html(`
    <header><a href="/unrelated/">Navigation item</a></header>
    <div class="series__list">
      <li><div class="item__contents is__series">
        <a class="movie__block is__series" href="${seriesUrl}" title="مسلسل كوفيد 25"><img src="/covers/series.webp"></a>
      </div></li>
      <li><div class="item__contents is__episode">
        <a class="movie__block is__episode" href="${episodeUrl}" title="مسلسل كوفيد 25 الحلقة 1"><img src="/covers/episode.webp"></a>
      </div></li>
    </div>`);
  const myseedCandidates = SearchPageParser.parse(myseedSearchHtml, origin);
  assert.equal(myseedCandidates.length, 2, 'MySeed .movie__block cards are extracted without navigation links');
  assert.deepEqual(myseedCandidates.map((item) => item.kind), ['series', 'episode'], 'MySeed result-card classes identify series and episode kinds');

  const myseedSeriesSearchHtml = html(`
    <nav><a href="/selary/">مسلسلات</a></nav>
    <div class="series__box">
      <a href="${seriesUrl}" title="مسلسل كوفيد 25"><div class="image__poster"><img src="/covers/series.webp"></div></a>
    </div>
  `);
  const myseedSeriesCandidates = SearchPageParser.parse(myseedSeriesSearchHtml, origin, 'series');
  assert.equal(myseedSeriesCandidates.length, 1, 'MySeed .series__box results are extracted without navigation links');
  assert.equal(myseedSeriesCandidates[0].kind, 'series', 'MySeed series search result is classified as a series');

  const manyCardsHtml = html(`<div class="series__list">${Array.from({ length: 25 }, (_, index) => `<a class="movie__block is__movie" href="/movie-${index}/" title="Movie ${index}"></a>`).join('')}</div>`);
  assert.equal(SearchPageParser.parse(manyCardsHtml, origin).length, 20, 'candidate count respects the 20-item processing limit');

  const requestedUrls = [];
  const fakeSearchClient = {
    siteOrigin: origin,
    async get(url) {
      requestedUrls.push(url);
      return { data: searchHtml };
    },
  };
  const searchService = new MediaSourceSearchService(fakeSearchClient);
  await searchService.discoverCandidates('كوفيد 25');
  await searchService.discoverCandidates('كوفيد 25', undefined, undefined, 'movies');
  await searchService.discoverCandidates('كوفيد 25', undefined, undefined, 'series');
  await searchService.discoverCandidates('كوفيد 25', undefined, undefined, 'episodes');
  const parsedSearchUrls = requestedUrls.map((value) => new URL(value));
  assert.equal(parsedSearchUrls[0].pathname, '/find/', 'search uses the /find/ route');
  assert.equal(parsedSearchUrls[0].searchParams.get('word'), 'كوفيد 25', 'search term is URL encoded as word');
  assert.equal(parsedSearchUrls[0].searchParams.get('type'), null, 'all search omits the type filter');
  assert.deepEqual(parsedSearchUrls.slice(1).map((url) => url.searchParams.get('type')), ['movies', 'series', 'episodes'], 'search tabs send their matching type filters');

  const seriesHtml = html(`
    <html><head><meta property="og:title" content="مسلسل كوفيد 25 | MySeed">
      <meta property="og:image" content="/wp-content/uploads/2022/09/logo333.webp">
    </head>
    <body><main><h1>مسلسل كوفيد 25</h1>
      <div class="single__cover"><img src="data:," data-src="/covers/covid.webp" alt="مسلسل كوفيد 25"></div>
      <ul>
        <li><div class="title__kit">سنة العرض :</div><ul class="tags__list"><li><a>2021</a></li></ul></li>
        <li><div class="title__kit">لغة العرض :</div><ul class="tags__list"><li><a>العربية</a></li></ul></li>
        <li><div class="title__kit">جودة العرض :</div><ul class="tags__list"><li><a>WEB-DL</a></li></ul></li>
        <li><div class="title__kit">بلد العرض :</div><ul class="tags__list"><li><a>مصر</a></li></ul></li>
        <li><div class="title__kit">تاريخ العرض :</div><a>28 أبريل</a></li>
      </ul>
      <style>.related-series-grid { display: grid }</style>
      <div class="series__list">
        <a class="movie__block is__episode" href="${episodeUrl}">الحلقة 1 الاولى</a>
        <a class="movie__block is__episode" href="${origin}/episode-2/">الحلقة 2 الثانية</a>
      </div>
    </main></body></html>`);
  const parsedSeries = MediaDetailsParser.parse(seriesHtml, 'مسلسل كوفيد 25', seriesUrl, 'series', origin);
  assert.equal(parsedSeries.isSeries, true, 'series detail page is recognized');
  assert.equal(parsedSeries.series.title, 'مسلسل كوفيد 25', 'series title is extracted');
  assert.equal(parsedSeries.series.image, origin + '/covers/covid.webp');
  assert.equal(parsedSeries.series.year, '2021');
  assert.equal(parsedSeries.series.language, 'العربية');
  assert.equal(parsedSeries.series.quality, 'WEB-DL');
  assert.equal(parsedSeries.series.country, 'مصر');
  assert.equal(parsedSeries.episodeUrls.length, 2, 'episode links are extracted from the series page');
  assert(parsedSeries.episodeUrls.includes(episodeUrl), 'encoded episode page URL is preserved');

  const episodeHtml = html(`
    <html><body><h1>مسلسل كوفيد 25 الحلقة 1 الاولى</h1>
      <a href="${seriesUrl}">مسلسل كوفيد 25</a>
      <a href="${watchUrl}">مشاهدة الآن</a>
    </body></html>`);
  const parsedEpisode = MediaDetailsParser.parse(episodeHtml, 'episode', episodeUrl, 'episode', origin);
  assert.equal(parsedEpisode.isSeries, true, 'standalone episode is grouped under its parent series');
  assert.equal(parsedEpisode.series.title, 'مسلسل كوفيد 25', 'parent series title is read from /selary/ link');
  assert.deepEqual(parsedEpisode.episodeUrls, [episodeUrl], 'standalone episode is processed as a single episode');

  const movieHtml = html(`<html><body><h1>فيلم تجريبي</h1><a href="/movie-demo/watch/">مشاهدة الآن</a><a href="/movie-demo/download/">تحميل</a></body></html>`);
  const parsedMovie = MediaDetailsParser.parse(movieHtml, 'movie', `${origin}/movie-demo/`, 'movie', origin);
  assert.equal(parsedMovie.isSeries, false, 'movie detail page remains a movie');
  assert.equal(parsedMovie.movie.qualities[0].mediaType, 'page', 'watch route is tagged as a playback page');
  assert.equal(parsedMovie.movie.qualities[0].watchUrl, `${origin}/movie-demo/watch/`);
  assert.equal(parsedMovie.movie.qualities[0].downloadUrl, `${origin}/movie-demo/download/`);

  const watchHtml = html(`<html><body>
    <iframe id="video_frame" src="/vids.php?t=opaque-player-id"></iframe>
    <picture><source src="/covers/mobile.webp"></picture>
    <script type="application/ld+json">{"contentUrl":"https://m.myseed.tv/video/451461.mp4","encodingFormat":"video/mp4"}</script>
  </body></html>`);
  const playbackSources = DownloadLinksParser.parseEpisodeQualities(watchHtml, watchUrl);
  assert.deepEqual(playbackSources.map((source) => source.mediaType), ['embed']);
  const directSources = DownloadLinksParser.parsePlaybackSources(
    html('<video><source src="/media/demo.mp4" type="video/mp4"></video>'),
    origin,
  );
  assert.equal(directSources[0].mediaType, 'video');
  assert.equal(directSources[0].watchUrl, origin + '/media/demo.mp4');

  const downloadUrl = episodeUrl + 'download/';
  const episodeWatchHtml = html(`<html><body>
    <a href="/another-episode/watch/">الحلقة التالية</a>
    <a href="${watchUrl}">الذهاب لصفحة المشاهدة</a>
    <a href="${downloadUrl}">الذهاب لصفحة التحميل</a>
  </body></html>`);
  const watchPages = DownloadLinksParser.parseEpisodeQualities(episodeWatchHtml, origin, episodeUrl);
  assert.equal(watchPages[0].mediaType, 'page', 'episode page returns its /watch/ page before playback resolution');
  assert.equal(watchPages[0].watchUrl, watchUrl, 'watch page link is retained');

  const fetchedUrls = [];
  const gatewayUrl = 'https://d.myseed.tv/player-gateway.php?src=myseed&t=opaque';
  const gatewayHtml = html(`<html><body><video id="player_1"><source src="https://cdnfdc01.cdn.makeup/d/token480/video.mp4" type="video/mp4"></video></body></html>`);
  const watchPageWithQualities = html(`<html><body>
    <ul class="qualities__list">
      <li class="active" data-quality="480">480p</li>
      <li data-quality="1080">1080p</li>
    </ul>
    <iframe id="video_frame" src="/vids.php?t=opaque-player-id"></iframe>
    <ul class="servers__list">
      <li class="active" data-post="451667" data-server="0" data-qu="480" data-direct-arabseed="1" data-file-size="146 MB" data-link="/vids.php?t=opaque-player-id">سيرفر 1</li>
    </ul>
    <script>main__obj = {'csrf__token': "csrf123"}; object__info = {'psot_id': '451667'};</script>
  </body></html>`);
  const vidsHtml = html(`<html><body><iframe src="${gatewayUrl}"></iframe></body></html>`);
  const arabseedEmbedHtml = html(`<html><body><video><source src="https://cdn63.cdn.makeup/d/token1080/video.mp4" type="video/mp4"></video></body></html>`);

  const fakePlaybackClient = {
    async get(url) {
      fetchedUrls.push(`GET ${url}`);
      if (url === watchUrl) return { data: watchPageWithQualities };
      if (url.includes('/vids.php')) return { data: vidsHtml };
      if (url === gatewayUrl) return { data: gatewayHtml };
      if (url.includes('d.arabseed.top/embed-abc123.html')) return { data: arabseedEmbedHtml };
      throw new Error(`Unexpected GET ${url}`);
    },
    async post(url, body) {
      fetchedUrls.push(`POST ${url}`);
      if (url.endsWith('/get__quality__servers/') && String(body).includes('quality=1080')) {
        return {
          data: {
            type: 'success',
            html: '<li class="active" data-post="451667" data-server="0" data-qu="1080" data-file-size="950 MB">سيرفر 0</li>',
            server: 'https://m.arabseed.me/embed-abc123.html',
          },
        };
      }
      return { data: { type: 'error' } };
    },
  };
  const resolver = new MediaPlaybackResolverService(fakePlaybackClient);
  const resolved = await resolver.resolveQualitiesSequential(watchPages);
  assert(fetchedUrls.includes(`GET ${watchUrl}`), 'resolver inspects MySeed watch page');
  assert(fetchedUrls.includes(`GET ${gatewayUrl}`), 'resolver follows player-gateway iframe to extract video');
  assert.deepEqual(resolved.map((source) => source.quality), ['1080p', '480p'], 'qualities are resolved and ordered highest first');
  assert.deepEqual(resolved.map((source) => source.mediaType), ['video', 'video'], 'resolved playback sources are direct video URLs for Plyr.io');
  assert.equal(resolved[0].watchUrl, 'https://cdn63.cdn.makeup/d/token1080/video.mp4');
  assert.equal(resolved[0].watchPageUrl, watchUrl, 'direct streams retain their source watch page for renewal');
  assert.equal(resolved[0].streamReferer, 'https://d.arabseed.top/');
  assert.equal(resolved[0].size, '950 MB');
  assert.equal(resolved[1].watchUrl, 'https://cdnfdc01.cdn.makeup/d/token480/video.mp4');
  assert.equal(resolved[1].streamReferer, 'https://d.myseed.tv/');
  assert.equal(resolved[1].size, '146 MB');

  const streamService = new MediaSourceStreamService();
  assert.equal(streamService.resolveBoundedRange('bytes=0-'), 'bytes=0-3145727', 'open-ended video range is capped to 3 MB');
  assert.doesNotThrow(() => streamService.validateUrl('https://cdn.myseed.tv/video.mp4'), 'MySeed subdomains are accepted by stream proxy');
  assert.doesNotThrow(() => streamService.validateUrl('https://cdnfdc01.cdn.makeup/d/token/video.mp4'), 'extracted CDN domains are accepted by stream proxy');
  assert.throws(
    () => streamService.validateUrl('https://video.example/video.mp4'),
    (error) => error.getStatus?.() === 400,
    'unapproved video hosts are rejected',
  );

  // Verify pure-TS MP4 moov parser + fMP4 keyframe segmenter + MediaHlsService
  const box = (type, ...parts) => {
    const payload = Buffer.concat(parts);
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 4, 'ascii');
    return Buffer.concat([hdr, payload]);
  };
  const fullBox = (type, ver, flags, ...parts) => {
    const vh = Buffer.from([ver, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff]);
    return box(type, vh, ...parts);
  };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; };

  const samplePayloads = Array.from({ length: 12 }, (_, i) => Buffer.alloc(64, i + 1));
  const mdatBox = box('mdat', ...samplePayloads);
  const ftypBox = box('ftyp', Buffer.from('isom', 'ascii'), u32(0x200), Buffer.from('isommp41', 'ascii'));

  // Build synthetic moov placed AFTER mdat (non-faststart layout)
  const mdatDataStart = ftypBox.length + 8;
  const stcoOffsets = [];
  let cursor = mdatDataStart;
  for (const s of samplePayloads) {
    stcoOffsets.push(u32(cursor));
    cursor += s.length;
  }

  const mvhdPayload = Buffer.alloc(96);
  mvhdPayload.writeUInt32BE(1000, 8);  // timescale = 1000
  mvhdPayload.writeUInt32BE(12000, 12); // duration = 12s
  mvhdPayload.writeUInt32BE(2, 92);    // next_track_ID
  const mvhd = fullBox('mvhd', 0, 0, mvhdPayload);

  const tkhdPayload = Buffer.alloc(80);
  tkhdPayload.writeUInt32BE(1, 8);     // track_ID = 1
  tkhdPayload.writeUInt32BE(12000, 16);
  const tkhd = fullBox('tkhd', 0, 3, tkhdPayload);

  const mdhdPayload = Buffer.alloc(20);
  mdhdPayload.writeUInt32BE(1000, 8);  // timescale = 1000
  mdhdPayload.writeUInt32BE(12000, 12);
  const mdhd = fullBox('mdhd', 0, 0, mdhdPayload);
  const hdlr = fullBox('hdlr', 0, 0, u32(0), Buffer.from('vide', 'ascii'), Buffer.alloc(12));
  const stsd = fullBox('stsd', 0, 0, u32(1), box('avc1', Buffer.alloc(24)));
  const stts = fullBox('stts', 0, 0, u32(1), u32(12), u32(1000)); // 12 samples * 1s = 12s
  const stss = fullBox('stss', 0, 0, u32(2), u32(1), u32(7));       // keyframes at sample 0 and 6 (t=0s and t=6s)
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
  const stsz = fullBox('stsz', 0, 0, u32(64), u32(12));
  const stco = fullBox('stco', 0, 0, u32(12), ...stcoOffsets);
  const stbl = box('stbl', stsd, stts, stss, stsc, stsz, stco);
  const minf = box('minf', fullBox('vmhd', 0, 1, Buffer.alloc(8)), stbl);
  const trak = box('trak', tkhd, box('mdia', mdhd, hdlr, minf));
  const moovBox = box('moov', mvhd, trak);
  const syntheticMp4 = Buffer.concat([ftypBox, mdatBox, moovBox]);

  const fakeRangeFetch = async (start, end) => syntheticMp4.subarray(start, end + 1);
  const initSlice = await fakeRangeFetch(0, Math.min(128, syntheticMp4.length - 1));
  const { moovBuf } = await fetchMoovAndFtyp(fakeRangeFetch, initSlice, syntheticMp4.length);
  const plan = buildMp4SegmentPlan(moovBuf, 6, syntheticMp4.length);
  assert.equal(plan.segments.length, 2, '12s video with keyframes at 0s and 6s splits into 2 HLS segments');
  assert.equal(plan.initSegment.toString('ascii', 4, 8), 'ftyp', 'synthesized init.mp4 begins with ftyp');
  const seg1 = await buildMediaSegment(plan, 1, fakeRangeFetch);
  assert.equal(seg1.toString('ascii', 4, 8), 'styp', 'synthesized .m4s segment begins with styp');

  const hlsSvc = new MediaHlsService({
    validateUrl: (u) => streamService.validateUrl(u),
    resolveCandidateReferers: () => ['https://d.myseed.tv/'],
    fetchBufferWithReferers: async (u, opts = {}) => {
      const m = String(opts.range || '').match(/^bytes=(\d+)-(\d+)$/);
      const s = m ? parseInt(m[1], 10) : 0;
      const e = m ? Math.min(parseInt(m[2], 10), syntheticMp4.length - 1) : syntheticMp4.length - 1;
      return {
        statusCode: 206,
        headers: {
          'content-type': 'video/mp4',
          'content-range': `bytes ${s}-${e}/${syntheticMp4.length}`,
        },
        body: syntheticMp4.subarray(s, e + 1),
        finalUrl: new URL(u),
        referer: 'https://d.myseed.tv/',
      };
    },
  });
  const m3u8Res = await hlsSvc.getPlaylist('https://cdn.myseed.tv/demo.mp4', undefined, '6');
  assert(m3u8Res.content.includes('/media/hls/init.mp4?'), 'HLS playlist references init.mp4');
  assert(m3u8Res.content.includes('/media/hls/seg/0.m4s?') && m3u8Res.content.includes('/media/hls/seg/1.m4s?'), 'HLS playlist lists time segments');

  console.log('Parser and source flow verification passed.');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
