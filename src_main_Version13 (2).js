// Apify SDK - toolkit for building Apify Actors (https://docs.apify.com/sdk/js/)
import { Actor } from 'apify';
import { CheerioCrawler, Dataset, RequestQueue } from 'crawlee';

// Initialize Actor runtime
await Actor.init();

// Input structure defined in input_schema.json
const {
    startUrls = ['https://www.google.com/search?q=layoffs+site:news', 'https://www.dol.gov/agencies/eta/layoffs'],
    sourcesToTag = ['news', 'WARN', 'press'],
    maxRequestsPerCrawl = 300,
    minLayoffThreshold = 50,
    includeRSS = true
} = (await Actor.getInput()) ?? {};

// Proxy configuration (recommended for production)
const proxyConfiguration = await Actor.createProxyConfiguration();

// Helper: parse numbers like "50", "1,200", "about 300", "100-200"
function extractNumber(text) {
    if (!text) return null;
    const cleaned = text.replace(/\u00A0/g, ' ').replace(/,/g, '');
    // find ranges like "100-200" or "100 to 200" -> take max
    const rangeMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)/i);
    if (rangeMatch) return Math.max(parseFloat(rangeMatch[1]), parseFloat(rangeMatch[2]));
    const single = cleaned.match(/(\d{1,3}(?:\d+)?)/);
    if (single) return parseInt(single[1], 10);
    return null;
}

// Heuristic: detect event type
function detectEventType(text) {
    const t = (text || '').toLowerCase();
    if (t.includes('layoff') || t.includes('laid off') || t.includes('layoffs')) return 'layoff';
    if (t.includes('closure') || t.includes('shut down') || t.includes('closing')) return 'closure';
    if (t.includes('furlough') || t.includes('furloughed')) return 'furlough';
    if (t.includes('reduction in force') || t.includes('r&d') && t.includes('force')) return 'rIF';
    return 'other';
}

// Basic RSS detection
function isRssLink(href) {
    return href && (href.endsWith('.rss') || href.endsWith('.xml') || href.includes('feed'));
}

// CheerioCrawler used because many press releases and WARN pages are static HTML.
// For JS-heavy news pages, consider migrating to PlaywrightCrawler.
const crawler = new CheerioCrawler({
    proxyConfiguration,
    maxRequestsPerCrawl,
    async requestHandler({ enqueueLinks, request, $, log, response }) {
        log.info('Processing', { url: request.loadedUrl });

        // If this is an RSS/ATOM feed and includeRSS is true, parse items
        try {
            const contentType = response?.headers?.['content-type'] || '';
            if (includeRSS && (contentType.includes('xml') || request.url.endsWith('.rss') || request.url.endsWith('.xml'))) {
                // Simple RSS parse via Cheerio XML parsing
                const items = $('item, entry').toArray();
                for (const itm of items) {
                    const $itm = $(itm);
                    const title = $itm.find('title').first().text().trim() || null;
                    const link = $itm.find('link').first().text().trim() || $itm.find('link').attr('href') || null;
                    const description = $itm.find('description, summary, content').first().text().trim() || null;
                    const pubDate = $itm.find('pubDate, published, updated').first().text().trim() || null;
                    const combined = [title, description].filter(Boolean).join(' ');
                    const eventType = detectEventType(combined);
                    const affectedCount = extractNumber(combined);

                    if (title && link) {
                        const rec = {
                            title,
                            url: link,
                            source: request.loadedUrl,
                            eventType,
                            affectedCount,
                            pubDate,
                            fetchedAt: new Date().toISOString()
                        };
                        if (!rec.affectedCount || rec.affectedCount >= minLayoffThreshold) {
                            log.info('Saving RSS item', { title: rec.title, url: rec.url });
                            await Dataset.pushData(rec);
                        }
                    }
                }
                return;
            }
        } catch (e) {
            log.warning('RSS parsing failed', { error: e.message });
        }

        // Enqueue internal links (news articles, press releases, WARN pages)
        try {
            await enqueueLinks({
                globs: [
                    '**/news/**',
                    '**/press-release/**',
                    '**/press-releases/**',
                    '**/press/**',
                    '**/article/**',
                    '**/warn/*',
                    '**/WARN*',
                    '**/rss*',
                    '**/*.xml',
                    '**/feed*'
                ],
                // follow typical link patterns
            });
        } catch (err) {
            log.warning('enqueueLinks failed', { error: err.message });
        }

        // Extract candidate text: headline, meta description, and body paragraphs
        const headline = $('h1, h2, .headline, .article-title').first().text().trim() || null;
        const metaDesc = $('meta[name="description"]').attr('content') || $('meta[property="og:description"]').attr('content') || null;
        const paragraphs = $('article p, .article-body p, p').slice(0, 40).map((i, el) => $(el).text().trim()).get().join(' ');
        const combinedText = [headline, metaDesc, paragraphs].filter(Boolean).join(' ');

        const eventType = detectEventType(combinedText);
        // Try to detect company name heuristically
        let company = null;
        // Common patterns: "Company X will lay off", "X to lay off", "X laying off"
        const companyMatch = combinedText.match(/([A-Z][A-Za-z&.\- ]{1,60}?)(?: (?:announced|will|to|says|said|plans|planning) (?:layoff|closing|furlough|reduce|cut))/);
        if (companyMatch) company = companyMatch[1].trim();
        // Fallback: find organization byline or meta
        if (!company) {
            const byline = $('.byline, .author, .source, .company-name').first().text().trim() || null;
            if (byline) company = byline;
        }

        // Attempt to find affected count in the text
        const affectedCount = extractNumber(combinedText);

        // Try to find explicit WARN table info if present (US WARN often contains tables)
        let warnTableData = null;
        $('table').each((i, table) => {
            try {
                const $table = $(table);
                const txt = $table.text();
                if (txt.toLowerCase().includes('mass layoff') || txt.toLowerCase().includes('warn')) {
                    warnTableData = txt.trim().slice(0, 2000);
                }
            } catch (e) {
                // ignore
            }
        });

        const url = request.loadedUrl;
        const rec = {
            title: headline || $('title').text().trim() || null,
            url,
            sourceType: url.toLowerCase().includes('dol.gov') || url.toLowerCase().includes('warn') ? 'WARN' : 'news',
            eventType,
            company: company || null,
            affectedCount: affectedCount || null,
            warnTableData: warnTableData || null,
            snippet: combinedText.slice(0, 1000),
            fetchedAt: new Date().toISOString()
        };

        // Save only if it appears to be a relevant event or contains a number above threshold
        if (eventType !== 'other' || (rec.affectedCount && rec.affectedCount >= minLayoffThreshold)) {
            log.info('Saving event', { company: rec.company, affectedCount: rec.affectedCount, url: rec.url });
            await Dataset.pushData(rec);
        } else {
            log.debug('Skipping non-layoff page', { url: rec.url });
        }
    },
    failedRequestHandler: async ({ request, error, log }) => {
        log.warning('Request failed', { url: request.url, error: error.message });
    }
});

await crawler.run(startUrls);

// Gracefully exit
await Actor.exit();