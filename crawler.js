const { google } = require('googleapis');
const axios = require('axios');
const sqlite3 = require('sqlite3').verbose();
const { open } = require('sqlite');
const fs = require('fs');
const { parse } = require('json2csv');

// ================== ЗАГРУЗКА КОНФИГУРАЦИЙ ==================
// Функция для безопасной загрузки JSON файлов
function loadConfigFile(filePath, defaultValue = []) {
    try {
        if (fs.existsSync(filePath)) {
            const content = fs.readFileSync(filePath, 'utf8');
            const data = JSON.parse(content);
            console.log(`✅ Загружен конфиг: ${filePath} (${data.length} элементов)`);
            return data;
        } else {
            console.log(`⚠️  Файл ${filePath} не найден, использую значения по умолчанию`);
            return defaultValue;
        }
    } catch (error) {
        console.error(`❌ Ошибка загрузки ${filePath}:`, error.message);
        return defaultValue;
    }
}

// Загружаем конфигурационные файлы
const PRIORITY_ANCHORS = loadConfigFile('./config_priority_anchors.json', [
    'website', 'site', 'official', 'get', 'book', 'buy', 'shop'
]);

const BLACKLIST_DOMAINS = loadConfigFile('./config_blacklist_domains.json', [
    'youtube.com', 'youtu.be', 'facebook.com', 'instagram.com',
    'tiktok.com', 'twitter.com', 'x.com', 'linkedin.com',
    'patreon.com', 't.me', 'discord.gg', 'linktr.ee', 'bio.site',
    'spotify.com', 'soundcloud.com', 'vimeo.com', 'twitch.tv',
    'reddit.com', 'pinterest.com', 'apple.co', 'play.google.com',
    'apps.apple.com', 'amazon.com', 'eventbrite.com', 'meetup.com',
    'calendly.com', 'notion.so', 'github.com', 'figma.com',
    'boosty.to', 'skillbox.ru'
]);

const API_KEYS = loadConfigFile('./config_api_keys.json');

// ================== КОНФИГУРАЦИЯ ==================
const CONFIG = {
    YOUTUBE_API_KEYS: API_KEYS,
    PRIORITY_ANCHORS: PRIORITY_ANCHORS,
    SEARCH_KEYWORDS: [
        'cottage',
    ],
    MIN_SUBSCRIBERS: 50000,
    LANGUAGE: 'en',
    MAX_CHANNELS_PER_KEYWORD: 20,
    RECHECK_DAYS: 60,
    BLACKLIST_DOMAINS: BLACKLIST_DOMAINS,
    OUTPUT_FILE: 'youtube_channels_with_websites.csv',
    DATABASE_FILE: 'youtube_scraper.db',
    MAX_CONCURRENT_CHECKS: 5,
    QUOTA_LIMIT: 10000,
    REQUEST_DELAY: 100
};

// ================== API KEY MANAGER ==================
class ApiKeyManager {
    constructor(apiKeys) {
        this.apiKeys = apiKeys;
        this.currentKeyIndex = 0;
        this.keyQuotas = {};
        this.keyFailures = {};
        
        apiKeys.forEach(key => {
            this.keyQuotas[key] = CONFIG.QUOTA_LIMIT;
            this.keyFailures[key] = 0;
        });
    }

    getCurrentKey() {
        return this.apiKeys[this.currentKeyIndex];
    }

    rotateKey() {
        this.currentKeyIndex = (this.currentKeyIndex + 1) % this.apiKeys.length;
        console.log(`🔄 Переключение на API ключ ${this.currentKeyIndex + 1}/${this.apiKeys.length}`);
        return this.getCurrentKey();
    }

    useQuota(amount) {
        const key = this.getCurrentKey();
        this.keyQuotas[key] -= amount;
        
        if (this.keyQuotas[key] <= 0) {
            console.log(`⚠️ Ключ ${this.currentKeyIndex + 1} исчерпал квоту, ротация...`);
            return this.rotateKey();
        }
        
        return key;
    }

    getRemainingQuota() {
        const key = this.getCurrentKey();
        return this.keyQuotas[key];
    }

    markFailure() {
        const key = this.getCurrentKey();
        this.keyFailures[key]++;
        
        if (this.keyFailures[key] > 3) {
            console.log(`⚠️ Ключ ${this.currentKeyIndex + 1} имеет много ошибок, ротация...`);
            return this.rotateKey();
        }
    }

    getYoutubeClient() {
        const key = this.getCurrentKey();
        return google.youtube({
            version: 'v3',
            auth: key
        });
    }

    getStats() {
        return {
            totalKeys: this.apiKeys.length,
            currentKeyIndex: this.currentKeyIndex,
            quotas: this.keyQuotas,
            failures: this.keyFailures
        };
    }
}

// ================== КЛАСС БАЗЫ ДАННЫХ ==================
class YouTubeScraperDatabase {
    constructor(dbPath) {
        this.dbPath = dbPath;
        this.db = null;
    }

    async init() {
        this.db = await open({
            filename: this.dbPath,
            driver: sqlite3.Database
        });

        await this.createTables();
        console.log(`✅ База данных подключена: ${this.dbPath}`);
    }

    async createTables() {
        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS channels (
                channel_id TEXT PRIMARY KEY,
                channel_title TEXT NOT NULL,
                custom_url TEXT,
                description TEXT,
                subscribers INTEGER,
                language TEXT,
                last_checked DATETIME,
                last_video_id TEXT,
                website_found BOOLEAN DEFAULT 0,
                website_url TEXT,
                check_count INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS websites (
                url TEXT PRIMARY KEY,
                domain TEXT NOT NULL,
                http_status INTEGER,
                title TEXT,
                has_contact_info BOOLEAN DEFAULT 0,
                is_business_site BOOLEAN DEFAULT 0,
                last_checked DATETIME,
                check_count INTEGER DEFAULT 0,
                channel_id TEXT,
                FOREIGN KEY (channel_id) REFERENCES channels(channel_id)
            )
        `);

        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS api_stats (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                api_key_index INTEGER,
                quota_used INTEGER,
                requests_made INTEGER,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        await this.db.exec('CREATE INDEX IF NOT EXISTS idx_channels_last_checked ON channels(last_checked)');
        await this.db.exec('CREATE INDEX IF NOT EXISTS idx_websites_domain ON websites(domain)');
        await this.db.exec('CREATE INDEX IF NOT EXISTS idx_websites_last_checked ON websites(last_checked)');
    }

    async shouldProcessChannel(channelId, recheckDays = 60) {
        const result = await this.db.get(
            `SELECT channel_id, last_checked, check_count 
             FROM channels 
             WHERE channel_id = ?`,
            [channelId]
        );

        if (!result) {
            return { shouldProcess: true, reason: 'Новый канал' };
        }

        const lastChecked = new Date(result.last_checked);
        const daysSinceLastCheck = (Date.now() - lastChecked.getTime()) / (1000 * 60 * 60 * 24);

        if (daysSinceLastCheck > recheckDays) {
            return { 
                shouldProcess: true, 
                reason: `Проверяли ${Math.floor(daysSinceLastCheck)} дней назад`,
                previousData: result
            };
        }

        return { 
            shouldProcess: false, 
            reason: `Недавно проверяли (${Math.floor(daysSinceLastCheck)} дней назад)`,
            previousData: result
        };
    }

    async saveChannel(channelData) {
        const now = new Date().toISOString();
        
        const existing = await this.db.get(
            'SELECT channel_id FROM channels WHERE channel_id = ?',
            [channelData.channel_id]
        );

        if (existing) {
            await this.db.run(
                `UPDATE channels SET
                    channel_title = COALESCE(?, channel_title),
                    custom_url = COALESCE(?, custom_url),
                    description = COALESCE(?, description),
                    subscribers = COALESCE(?, subscribers),
                    language = COALESCE(?, language),
                    last_checked = ?,
                    last_video_id = COALESCE(?, last_video_id),
                    website_found = COALESCE(?, website_found),
                    website_url = COALESCE(?, website_url),
                    check_count = check_count + 1,
                    updated_at = ?
                WHERE channel_id = ?`,
                [
                    channelData.channel_title,
                    channelData.custom_url,
                    channelData.description,
                    channelData.subscribers,
                    channelData.language,
                    now,
                    channelData.last_video_id,
                    channelData.website_found ? 1 : 0,
                    channelData.website_url,
                    now,
                    channelData.channel_id
                ]
            );
        } else {
            await this.db.run(
                `INSERT INTO channels (
                    channel_id, channel_title, custom_url, description,
                    subscribers, language, last_checked, last_video_id,
                    website_found, website_url, check_count
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
                [
                    channelData.channel_id,
                    channelData.channel_title,
                    channelData.custom_url,
                    channelData.description,
                    channelData.subscribers,
                    channelData.language,
                    now,
                    channelData.last_video_id,
                    channelData.website_found ? 1 : 0,
                    channelData.website_url
                ]
            );
        }

        return true;
    }

    async saveWebsite(websiteData) {
        const now = new Date().toISOString();
        
        const existing = await this.db.get(
            'SELECT url FROM websites WHERE url = ?',
            [websiteData.url]
        );

        if (existing) {
            await this.db.run(
                `UPDATE websites SET
                    http_status = COALESCE(?, http_status),
                    title = COALESCE(?, title),
                    has_contact_info = COALESCE(?, has_contact_info),
                    is_business_site = COALESCE(?, is_business_site),
                    last_checked = ?,
                    check_count = check_count + 1,
                    channel_id = COALESCE(?, channel_id)
                WHERE url = ?`,
                [
                    websiteData.http_status,
                    websiteData.title,
                    websiteData.has_contact_info ? 1 : 0,
                    websiteData.is_business_site ? 1 : 0,
                    now,
                    websiteData.channel_id,
                    websiteData.url
                ]
            );
        } else {
            await this.db.run(
                `INSERT INTO websites (
                    url, domain, http_status, title, has_contact_info,
                    is_business_site, last_checked, check_count, channel_id
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
                [
                    websiteData.url,
                    websiteData.domain,
                    websiteData.http_status,
                    websiteData.title,
                    websiteData.has_contact_info ? 1 : 0,
                    websiteData.is_business_site ? 1 : 0,
                    now,
                    websiteData.channel_id
                ]
            );
        }

        return true;
    }

    async getWebsiteInfo(url, maxAgeDays = 7) {
        const result = await this.db.get(
            `SELECT * FROM websites WHERE url = ?`,
            [url]
        );

        if (!result) {
            return { exists: false, data: null };
        }

        const lastChecked = new Date(result.last_checked);
        const daysSinceLastCheck = (Date.now() - lastChecked.getTime()) / (1000 * 60 * 60 * 24);

        return {
            exists: true,
            data: result,
            needsRefresh: daysSinceLastCheck > maxAgeDays,
            daysSinceLastCheck: Math.floor(daysSinceLastCheck)
        };
    }

    async getStats() {
        const stats = await this.db.get(`
            SELECT 
                COUNT(*) as total_channels,
                SUM(CASE WHEN website_found = 1 THEN 1 ELSE 0 END) as channels_with_website,
                AVG(subscribers) as avg_subscribers,
                MIN(last_checked) as first_check,
                MAX(last_checked) as last_check
            FROM channels
        `);

        const recentChannels = await this.db.get(`
            SELECT COUNT(*) as recent_channels
            FROM channels 
            WHERE last_checked > datetime('now', '-7 days')
        `);

        return { ...stats, ...recentChannels };
    }

    async exportAllDataToCSV(filename) {
        const channels = await this.db.all(`
            SELECT 
                c.channel_id,
                c.channel_title,
                c.custom_url,
                c.subscribers,
                c.language,
                c.last_checked,
                c.website_found,
                c.website_url,
                c.check_count,
                w.http_status,
                w.title as website_title,
                w.has_contact_info,
                w.is_business_site
            FROM channels c
            LEFT JOIN websites w ON c.website_url = w.url
            WHERE c.website_found = 1
            ORDER BY c.subscribers DESC
        `);

        if (channels.length === 0) {
            console.log('Нет данных для экспорта из базы данных');
            return false;
        }

        const csv = parse(channels);
        fs.writeFileSync(filename, csv);
        console.log(`📊 Экспортировано ${channels.length} записей из БД в ${filename}`);
        return true;
    }

    async close() {
        if (this.db) {
            await this.db.close();
        }
    }
}

// ================== ОСНОВНОЙ КЛАСС СКРАПЕРА ==================
class YouTubeChannelScraper {
    constructor(config, database, apiKeyManager) {
        this.config = config;
        this.database = database;
        this.apiKeyManager = apiKeyManager;
        this.results = [];
        this.processedChannels = new Set();
        this.quotaUsed = 0;
        this.channelsProcessed = 0;
    }

    async sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Экспорт текущих результатов в CSV
    async exportResultsToCSV() {
        if (this.results.length === 0) {
            console.log('Нет результатов для экспорта');
            return false;
        }

        const structuredResults = this.results.map(result => ({
            'Дата': result.date,
            'Название канала': result.channel_title,
            'Ссылка на последнее видео': result.last_video_url,
            'Сайт': result.website_url,
            'Контактная информация': result.has_contact_info,
            'Бизнес-сайт': result.is_business_site,
            'Ключевое слово': result.source_keyword
        }));

        const csv = parse(structuredResults, {
            fields: [
                'Дата',
                'Название канала', 
                'Ссылка на последнее видео',
                'Сайт',
                'Контактная информация',
                'Бизнес-сайт',
                'Ключевое слово'
            ],
            delimiter: ';',
            withBOM: true
        });

        fs.writeFileSync(this.config.OUTPUT_FILE, csv);
        console.log(`💾 CSV файл сохранен: ${this.config.OUTPUT_FILE}`);
        console.log(`📊 Экспортировано записей: ${this.results.length}`);
        
        await this.createHTMLReport();
        
        return true;
    }

    // Создаем HTML отчет
    async createHTMLReport() {
        const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>YouTube Channels Report</title>
            <style>
                body { font-family: Arial, sans-serif; margin: 40px; }
                table { border-collapse: collapse; width: 100%; }
                th, td { border: 1px solid #ddd; padding: 12px; text-align: left; }
                th { background-color: #f2f2f2; }
                tr:nth-child(even) { background-color: #f9f9f9; }
                .business-site { background-color: #e8f5e8; }
                .has-contact { background-color: #e3f2fd; }
            </style>
        </head>
        <body>
            <h1>YouTube Channels Report</h1>
            <p>Generated: ${new Date().toLocaleString()}</p>
            <p>Total channels: ${this.results.length}</p>
            
            <table>
                <tr>
                    <th>Дата</th>
                    <th>Название канала</th>
                    <th>Последнее видео</th>
                    <th>Сайт</th>
                    <th>Контакты</th>
                    <th>Бизнес-сайт</th>
                    <th>Ключевое слово</th>
                </tr>
                ${this.results.map(result => `
                <tr class="${result.is_business_site === 'Да' ? 'business-site' : ''}">
                    <td>${result.date}</td>
                    <td>${result.channel_title}</td>
                    <td><a href="${result.last_video_url}" target="_blank">Ссылка</a></td>
                    <td><a href="${result.website_url}" target="_blank">${result.website_url}</a></td>
                    <td>${result.has_contact_info}</td>
                    <td>${result.is_business_site}</td>
                    <td>${result.source_keyword}</td>
                </tr>
                `).join('')}
            </table>
        </body>
        </html>
        `;
        
        fs.writeFileSync('report.html', html);
        console.log('📋 HTML отчет создан: report.html');
    }

    async searchChannelsByKeyword(keyword) {
        try {
            console.log(`🔍 Ищу каналы по ключевому слову: "${keyword}"`);
            
            const youtube = this.apiKeyManager.getYoutubeClient();
            this.apiKeyManager.useQuota(1);
            
            const response = await youtube.search.list({
                part: 'snippet',
                q: keyword,
                type: 'channel',
                maxResults: this.config.MAX_CHANNELS_PER_KEYWORD,
                relevanceLanguage: this.config.LANGUAGE
            });

            const channels = [];
            for (const item of response.data.items) {
                const channelId = item.snippet.channelId;
                if (!this.processedChannels.has(channelId)) {
                    channels.push({
                        id: channelId,
                        title: item.snippet.channelTitle,
                        description: item.snippet.description
                    });
                    this.processedChannels.add(channelId);
                }
            }
            
            console.log(`   Найдено новых каналов: ${channels.length}`);
            return channels;
            
        } catch (error) {
            console.error(`   Ошибка поиска: ${error.message}`);
            this.apiKeyManager.markFailure();
            return [];
        }
    }

    async getChannelsDetailsBatch(channelIds) {
        try {
            if (channelIds.length === 0) return [];
            
            const youtube = this.apiKeyManager.getYoutubeClient();
            this.apiKeyManager.useQuota(1);
            
            const response = await youtube.channels.list({
                part: 'snippet,statistics,contentDetails',
                id: channelIds.join(','),
                maxResults: 50
            });

            const results = [];
            for (const channel of response.data.items) {
                const subscribers = parseInt(channel.statistics.subscriberCount) || 0;
                
                if (subscribers >= this.config.MIN_SUBSCRIBERS) {
                    console.log(`   ✓ ${channel.snippet.title}: ${subscribers.toLocaleString()} подписчиков`);
                    
                    results.push({
                        id: channel.id,
                        title: channel.snippet.title,
                        description: channel.snippet.description,
                        subscribers: subscribers,
                        customUrl: channel.snippet.customUrl,
                        publishedAt: channel.snippet.publishedAt,
                        language: channel.snippet.defaultLanguage || this.config.LANGUAGE,
                        uploadsPlaylistId: channel.contentDetails?.relatedPlaylists?.uploads
                    });
                } else {
                    console.log(`   ✗ ${channel.snippet.title}: ${subscribers} подписчиков (<${this.config.MIN_SUBSCRIBERS})`);
                }
            }
            
            return results;
            
        } catch (error) {
            console.error(`   Ошибка получения данных каналов: ${error.message}`);
            this.apiKeyManager.markFailure();
            return [];
        }
    }

    async getLatestVideoOptimized(channelId, uploadsPlaylistId) {
        try {
            if (!uploadsPlaylistId) {
                const youtube = this.apiKeyManager.getYoutubeClient();
                this.apiKeyManager.useQuota(1);
                
                const channelResponse = await youtube.channels.list({
                    part: 'contentDetails',
                    id: channelId
                });

                if (!channelResponse.data.items[0]) return null;
                uploadsPlaylistId = channelResponse.data.items[0].contentDetails.relatedPlaylists.uploads;
            }

            const youtube = this.apiKeyManager.getYoutubeClient();
            this.apiKeyManager.useQuota(1);
            
            const playlistResponse = await youtube.playlistItems.list({
                part: 'snippet',
                playlistId: uploadsPlaylistId,
                maxResults: 1
            });

            if (!playlistResponse.data.items[0]) {
                console.log(`   ✗ Нет видео на канале`);
                return null;
            }

            const video = playlistResponse.data.items[0];
            return {
                videoId: video.snippet.resourceId.videoId,
                title: video.snippet.title,
                publishedAt: video.snippet.publishedAt,
                url: `https://youtube.com/watch?v=${video.snippet.resourceId.videoId}`
            };

        } catch (error) {
            console.error(`   Ошибка получения видео: ${error.message}`);
            this.apiKeyManager.markFailure();
            return null;
        }
    }

    async getVideoDescriptionsBatch(videoIds) {
        try {
            if (videoIds.length === 0) return {};
            
            const youtube = this.apiKeyManager.getYoutubeClient();
            this.apiKeyManager.useQuota(1);
            
            const response = await youtube.videos.list({
                part: 'snippet',
                id: videoIds.join(',')
            });

            const descriptions = {};
            for (const video of response.data.items) {
                descriptions[video.id] = video.snippet.description || '';
            }
            
            return descriptions;
            
        } catch (error) {
            console.error(`   Ошибка получения описаний видео: ${error.message}`);
            this.apiKeyManager.markFailure();
            return {};
        }
    }

    extractWebsiteLinks(text) {
        if (!text) return [];
        
        const urlRegex = /(https?:\/\/[^\s]+)/g;
        const links = text.match(urlRegex) || [];
        
        const filteredLinks = [];
        
        links.forEach(link => {
            try {
                const url = new URL(link);
                const domain = url.hostname.replace('www.', '').toLowerCase();
                
                const isBlacklisted = this.config.BLACKLIST_DOMAINS.some(blacklisted => 
                    domain.includes(blacklisted.toLowerCase())
                );
                
                if (!isBlacklisted) {
                    const anchorText = this.extractAnchorText(text, link).toLowerCase();
                    
                    const priorityAnchors = this.config.PRIORITY_ANCHORS || ['website', 'site', 'official'];
                    const isPriority = priorityAnchors.some(anchor => 
                        anchorText.includes(anchor.toLowerCase())
                    );
                    
                    filteredLinks.push({
                        url: link,
                        domain: domain,
                        anchor: anchorText.substring(0, 100),
                        priority: isPriority
                    });
                }
            } catch (e) {}
        });
        
        return filteredLinks.sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0));
    }

    extractAnchorText(text, url) {
        const index = text.indexOf(url);
        const start = Math.max(0, index - 30);
        const end = Math.min(text.length, index + url.length + 30);
        return text.substring(start, end).replace(/\n/g, ' ').trim();
    }

    async checkWebsitesBatch(links, channelId = null) {
        const results = [];
        const promises = [];
        
        for (let i = 0; i < links.length && i < this.config.MAX_CONCURRENT_CHECKS; i++) {
            promises.push(this.checkWebsite(links[i].url, channelId));
        }
        
        const batchResults = await Promise.all(promises);
        results.push(...batchResults);
        
        return results;
    }

    async checkWebsite(url, channelId = null) {
        try {
            const cached = await this.database.getWebsiteInfo(url, 7);
            
            if (cached.exists && !cached.needsRefresh) {
                console.log(`   📁 Сайт из кэша (проверяли ${cached.daysSinceLastCheck} дней назад)`);
                return {
                    ...cached.data,
                    fromCache: true
                };
            }

            console.log(`   🔍 Проверяю сайт: ${url}`);
            
            const response = await axios.get(url, {
                timeout: 5000,
                headers: { 'User-Agent': 'Mozilla/5.0' },
                maxRedirects: 5
            });

            const $ = require('cheerio').load(response.data);
            const title = $('title').text() || '';
            const h1 = $('h1').first().text() || '';
            
            const hasContactInfo = $('a[href*="mailto:"]').length > 0 || 
                                  $('a[href*="tel:"]').length > 0 ||
                                  $('a:contains("contact")').length > 0 ||
                                  $('a:contains("Contact")').length > 0;
            
            const isBusinessSite = !title.includes('Linktree') &&
                                 !title.includes('linktr.ee') &&
                                 title.length > 5 &&
                                 (h1.length > 3 || hasContactInfo);

            const websiteData = {
                url: url,
                domain: new URL(url).hostname,
                http_status: response.status,
                title: title.substring(0, 200),
                has_contact_info: hasContactInfo,
                is_business_site: isBusinessSite,
                channel_id: channelId
            };

            await this.database.saveWebsite(websiteData);

            return {
                ...websiteData,
                fromCache: false
            };

        } catch (error) {
            console.log(`   ❌ Ошибка проверки сайта: ${error.message}`);
            
            const websiteData = {
                url: url,
                domain: new URL(url).hostname,
                http_status: error.response?.status || 0,
                title: '',
                has_contact_info: false,
                is_business_site: false,
                channel_id: channelId
            };

            await this.database.saveWebsite(websiteData);

            return {
                ...websiteData,
                fromCache: false,
                error: error.message
            };
        }
    }

    async run() {
        console.log('🚀 Запуск оптимизированного YouTube Channel Scraper...\n');
        
        // Показываем загруженные конфиги
        console.log(`📁 Загружено приоритетных анкоров: ${this.config.PRIORITY_ANCHORS.length}`);
        console.log(`📁 Загружено доменов в черном списке: ${this.config.BLACKLIST_DOMAINS.length}`);
        
        const stats = await this.database.getStats();
        console.log(`📊 Статистика базы данных:`);
        console.log(`   Всего каналов: ${stats.total_channels || 0}`);
        console.log(`   Каналов с сайтами: ${stats.channels_with_website || 0}`);
        console.log(`   API ключей доступно: ${this.apiKeyManager.apiKeys.length}`);
        console.log(`   Остаток квоты на текущем ключе: ${this.apiKeyManager.getRemainingQuota()}\n`);
        
        let allChannels = [];
        for (const keyword of this.config.SEARCH_KEYWORDS) {
            const channels = await this.searchChannelsByKeyword(keyword);
            allChannels = [...allChannels, ...channels];
            await this.sleep(this.config.REQUEST_DELAY);
        }
        
        console.log(`\n📊 Всего найдено уникальных каналов: ${allChannels.length}\n`);
        
        const batchSize = 50;
        for (let batchStart = 0; batchStart < allChannels.length; batchStart += batchSize) {
            const batchEnd = Math.min(batchStart + batchSize, allChannels.length);
            const batch = allChannels.slice(batchStart, batchEnd);
            
            console.log(`\n📦 Обработка группы ${batchStart/batchSize + 1}/${Math.ceil(allChannels.length/batchSize)}`);
            
            const channelIds = batch.map(c => c.id);
            const channelsDetails = await this.getChannelsDetailsBatch(channelIds);
            
            const videoPromises = channelsDetails.map(async (channel) => {
                const shouldProcess = await this.database.shouldProcessChannel(
                    channel.id, 
                    this.config.RECHECK_DAYS
                );
                
                if (!shouldProcess.shouldProcess) {
                    console.log(`   ⏭️ ${channel.title}: ${shouldProcess.reason}`);
                    return null;
                }
                
                console.log(`   ✅ ${channel.title}: ${shouldProcess.reason}`);
                
                const video = await this.getLatestVideoOptimized(channel.id, channel.uploadsPlaylistId);
                if (!video) return null;
                
                return {
                    channel: channel,
                    video: video,
                    videoId: video.videoId
                };
            });
            
            const videosData = (await Promise.all(videoPromises)).filter(v => v !== null);
            
            const videoIds = videosData.map(v => v.videoId);
            const videoDescriptions = await this.getVideoDescriptionsBatch(videoIds);
            
            for (const data of videosData) {
                if (!data) continue;
                
                const { channel, video } = data;
                const videoDescription = videoDescriptions[video.videoId] || '';
                
                const channelLinks = this.extractWebsiteLinks(channel.description);
                const videoLinks = this.extractWebsiteLinks(videoDescription);
                const allLinks = [...channelLinks, ...videoLinks];
                const uniqueLinks = Array.from(
                    new Map(allLinks.map(link => [link.url, link])).values()
                );
                
                let primaryWebsite = null;
                let websiteData = null;
                
                if (uniqueLinks.length > 0) {
                    const websiteResults = await this.checkWebsitesBatch(uniqueLinks, channel.id);
                    const validWebsites = websiteResults.filter(w => w.is_business_site);
                    
                    if (validWebsites.length > 0) {
                        websiteData = validWebsites[0];
                        primaryWebsite = {
                            url: uniqueLinks[0].url,
                            domain: uniqueLinks[0].domain,
                            anchor: uniqueLinks[0].anchor,
                            ...websiteData
                        };
                        
                        console.log(`   🌐 ${channel.title}: ${uniqueLinks[0].domain}`);
                        console.log(`      Бизнес-сайт: Да, Из кэша: ${websiteData.fromCache ? 'Да' : 'Нет'}`);
                    }
                }
                
                await this.database.saveChannel({
                    channel_id: channel.id,
                    channel_title: channel.title,
                    custom_url: channel.customUrl,
                    description: channel.description.substring(0, 1000),
                    subscribers: channel.subscribers,
                    language: channel.language,
                    last_video_id: video.videoId,
                    website_found: uniqueLinks.length > 0,
                    website_url: primaryWebsite?.url || null
                });
                
                if (primaryWebsite && websiteData?.is_business_site) {
                    this.results.push({
                        date: new Date().toISOString().split('T')[0],
                        channel_title: channel.title,
                        last_video_url: video.url,
                        website_url: primaryWebsite.url,
                        has_contact_info: websiteData.has_contact_info ? 'Да' : 'Нет',
                        is_business_site: 'Да',
                        source_keyword: this.config.SEARCH_KEYWORDS.find(k => 
                            channel.description.toLowerCase().includes(k.toLowerCase()) || 
                            channel.title.toLowerCase().includes(k.toLowerCase())
                        ) || 'unknown'
                    });
                }
                
                this.channelsProcessed++;
                
                await this.sleep(this.config.REQUEST_DELAY);
            }
            
            await this.sleep(2000);
            
            if (this.apiKeyManager.getRemainingQuota() < 100) {
                console.log(`⚠️ Мало квоты (${this.apiKeyManager.getRemainingQuota()}), ротация ключа...`);
                this.apiKeyManager.rotateKey();
            }
        }
        
        if (this.results.length > 0) {
            await this.exportResultsToCSV();
        }

        await this.database.exportAllDataToCSV('database_export.csv');
        
        const apiStats = this.apiKeyManager.getStats();
        console.log('\n' + '='.repeat(60));
        console.log('🎉 Сбор данных завершен!');
        console.log('📊 Финальная статистика:');
        console.log(`   Обработано каналов: ${this.channelsProcessed}`);
        console.log(`   Найдено сайтов: ${this.results.length}`);
        console.log(`   Использовано API ключей: ${apiStats.totalKeys}`);
        console.log('='.repeat(60));
        
        return {
            channelsProcessed: this.channelsProcessed,
            websitesFound: this.results.length,
            apiKeysUsed: apiStats.totalKeys,
            quotas: apiStats.quotas
        };
    }
}

// ================== ЗАПУСК СКРИПТА ==================
async function main() {
    if (CONFIG.YOUTUBE_API_KEYS.length === 0 || CONFIG.YOUTUBE_API_KEYS[0] === 'YOUR_YOUTUBE_API_KEY') {
        console.error('\n❌ ОШИБКА: Установите YouTube API ключи');
        process.exit(1);
    }
    
    console.log(`
    ============================================
    Оптимизированный YouTube Channel Scraper
    Поддержка ${CONFIG.YOUTUBE_API_KEYS.length} API ключей
    Конфигурация загружается из внешних файлов
    ============================================
    `);
    
    const apiKeyManager = new ApiKeyManager(CONFIG.YOUTUBE_API_KEYS);
    
    const database = new YouTubeScraperDatabase(CONFIG.DATABASE_FILE);
    await database.init();
    
    const scraper = new YouTubeChannelScraper(CONFIG, database, apiKeyManager);
    const results = await scraper.run();
    
    await database.close();
    console.log('\n✅ База данных закрыта');
    
    // Создаем README файл с инструкциями
    createConfigReadme();
}

// Создаем файл README с инструкциями
function createConfigReadme() {
    const readme = `
# 📁 Конфигурационные файлы YouTube Scraper

## Файлы конфигурации:

### 1. config_priority_anchors.json
Список ключевых слов для определения приоритетных ссылок.
Формат: JSON массив строк.

Пример:
[
  "website",
  "site", 
  "official",
  "buy",
  "shop",
  "сайт",
  "официальный",
  "купить",
  "магазин"
]

### 2. config_blacklist_domains.json  
Список доменов, которые нужно игнорировать.
Формат: JSON массив строк.

Пример:
[
  "youtube.com",
  "facebook.com",
  "instagram.com",
  "twitter.com"
]

## 📝 Как редактировать:

1. Откройте нужный файл в текстовом редакторе
2. Добавьте или удалите элементы из массива
3. Сохраните файл
4. Перезапустите скрапер

## 🔄 Автоматическая перезагрузка:
Конфигурация загружается при каждом запуске скрапера.
Нет необходимости перекомпилировать код.

## ⚠️ Важно:
- Файлы должны быть в формате JSON
- Каждый элемент массива в кавычках
- Не добавляйте запятую после последнего элемента
- Если файл не найден, будут использованы значения по умолчанию

## 📊 Текущая конфигурация:
- Приоритетных анкоров: ${CONFIG.PRIORITY_ANCHORS.length}
- Доменов в черном списке: ${CONFIG.BLACKLIST_DOMAINS.length}
- API ключей: ${CONFIG.YOUTUBE_API_KEYS.length}
- Ключевых слов поиска: ${CONFIG.SEARCH_KEYWORDS.length}
    `;
    
    fs.writeFileSync('CONFIG_README.md', readme);
    console.log('📖 Файл с инструкциями создан: CONFIG_README.md');
}

main().catch(async (error) => {
    console.error('\n❌ Критическая ошибка:', error.message);
    console.error(error.stack);
    
    try {
        const db = new YouTubeScraperDatabase(CONFIG.DATABASE_FILE);
        await db.close();
    } catch (e) {}
    
    process.exit(1);
});