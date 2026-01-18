const { google } = require('googleapis');
const axios = require('axios');
const sqlite3 = require('sqlite3').verbose();
const { open } = require('sqlite');
const fs = require('fs');
const { parse } = require('json2csv');

// ================== КОНФИГУРАЦИЯ ==================
const CONFIG = {
    YOUTUBE_API_KEY: 'YOUR_YOUTUBE_API_KEY',
    SEARCH_KEYWORDS: [
        'cottage',
    ],
    MIN_SUBSCRIBERS: 50000,
    LANGUAGE: 'en',
    MAX_CHANNELS_PER_KEYWORD: 3,
    RECHECK_DAYS: 30, // Через сколько дней перепроверять канал
    BLACKLIST_DOMAINS: [
        'youtube.com', 'youtu.be', 'facebook.com', 'instagram.com',
        'tiktok.com', 'twitter.com', 'x.com', 'linkedin.com',
        'patreon.com', 't.me', 'discord.gg', 'linktr.ee', 'bio.site',
        'spotify.com', 'soundcloud.com', 'vimeo.com', 'twitch.tv',
        'reddit.com', 'pinterest.com', 'apple.co', 'play.google.com',
        'apps.apple.com', 'amazon.com', 'eventbrite.com', 'meetup.com',
        'calendly.com', 'notion.so', 'github.com', 'figma.com','patreon.com',
        'boosty.to','skillbox.ru'
    ],
    OUTPUT_FILE: 'youtube_channels_with_websites.csv',
    DATABASE_FILE: 'youtube_scraper.db'
};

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
        // Таблица для отслеживания каналов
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

        // Таблица для проверенных сайтов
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

        // Таблица для истории поиска (логирование)
        await this.db.exec(`
            CREATE TABLE IF NOT EXISTS search_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                search_keyword TEXT,
                channels_found INTEGER,
                processed_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // Создаем индексы для быстрого поиска
        await this.db.exec('CREATE INDEX IF NOT EXISTS idx_channels_last_checked ON channels(last_checked)');
        await this.db.exec('CREATE INDEX IF NOT EXISTS idx_websites_domain ON websites(domain)');
        await this.db.exec('CREATE INDEX IF NOT EXISTS idx_websites_last_checked ON websites(last_checked)');
    }

    // Проверяем, нужно ли обрабатывать канал
    async shouldProcessChannel(channelId, recheckDays = 30) {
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

    // Сохраняем или обновляем информацию о канале
    async saveChannel(channelData) {
        const now = new Date().toISOString();
        
        const existing = await this.db.get(
            'SELECT channel_id FROM channels WHERE channel_id = ?',
            [channelData.channel_id]
        );

        if (existing) {
            // Обновляем существующую запись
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
            // Создаем новую запись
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

    // Сохраняем информацию о сайте
    async saveWebsite(websiteData) {
        const now = new Date().toISOString();
        
        const existing = await this.db.get(
            'SELECT url FROM websites WHERE url = ?',
            [websiteData.url]
        );

        if (existing) {
            // Обновляем существующую запись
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
            // Создаем новую запись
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

    // Проверяем, есть ли сайт в базе и актуальна ли информация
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

    // Получаем статистику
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

    // Экспорт данных в CSV
    async exportToCSV(filename) {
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
            console.log('Нет данных для экспорта');
            return false;
        }

        const csv = parse(channels);
        fs.writeFileSync(filename, csv);
        console.log(`✅ Экспортировано ${channels.length} записей в ${filename}`);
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
    constructor(config, database) {
        this.config = config;
        this.database = database;
        this.youtube = google.youtube({
            version: 'v3',
            auth: config.YOUTUBE_API_KEY
        });
        this.results = [];
        this.processedChannels = new Set();
    }

    async sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Поиск каналов по ключевым словам
    async searchChannelsByKeyword(keyword) {
        try {
            console.log(`🔍 Ищу каналы по ключевому слову: "${keyword}"`);
            
            const response = await this.youtube.search.list({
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
            return [];
        }
    }

    // Получение детальной информации о канале
    async getChannelDetails(channelId) {
        try {
            const response = await this.youtube.channels.list({
                part: 'snippet,statistics',
                id: channelId
            });

            if (!response.data.items[0]) return null;

            const channel = response.data.items[0];
            const subscribers = parseInt(channel.statistics.subscriberCount) || 0;
            
            if (subscribers < this.config.MIN_SUBSCRIBERS) {
                console.log(`   ✗ ${channel.snippet.title}: ${subscribers} подписчиков (<${this.config.MIN_SUBSCRIBERS})`);
                return null;
            }

            console.log(`   ✓ ${channel.snippet.title}: ${subscribers.toLocaleString()} подписчиков`);

            return {
                id: channelId,
                title: channel.snippet.title,
                description: channel.snippet.description,
                subscribers: subscribers,
                customUrl: channel.snippet.customUrl,
                publishedAt: channel.snippet.publishedAt,
                language: channel.snippet.defaultLanguage || this.config.LANGUAGE
            };

        } catch (error) {
            console.error(`   Ошибка получения данных канала: ${error.message}`);
            return null;
        }
    }

    // Получение последнего видео канала
    async getLatestVideo(channelId) {
        try {
            const response = await this.youtube.search.list({
                part: 'snippet',
                channelId: channelId,
                order: 'date',
                type: 'video',
                maxResults: 1
            });

            if (!response.data.items[0]) {
                console.log(`   ✗ Нет видео на канале`);
                return null;
            }

            const video = response.data.items[0];
            return {
                videoId: video.id.videoId,
                title: video.snippet.title,
                publishedAt: video.snippet.publishedAt,
                url: `https://youtube.com/watch?v=${video.id.videoId}`
            };

        } catch (error) {
            console.error(`   Ошибка получения видео: ${error.message}`);
            return null;
        }
    }

    // Получение описания видео
    async getVideoDescription(videoId) {
        try {
            const response = await this.youtube.videos.list({
                part: 'snippet',
                id: videoId
            });

            return response.data.items[0]?.snippet?.description || '';
        } catch (error) {
            console.error(`   Ошибка получения описания видео: ${error.message}`);
            return '';
        }
    }

    // Извлечение и фильтрация ссылок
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
                    const priorityAnchors = ['website', 'site', 'official', 'get', 'book', 'buy', 'shop'];
                    const isPriority = priorityAnchors.some(anchor => anchorText.includes(anchor));
                    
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

    // Проверка сайта с кэшированием в базе данных
    async checkWebsite(url, channelId = null) {
        try {
            // Проверяем, есть ли сайт в базе данных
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
            
            // Проверяем признаки бизнес-сайта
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

            // Сохраняем в базу данных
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

            // Сохраняем даже неудачную попытку
            await this.database.saveWebsite(websiteData);

            return {
                ...websiteData,
                fromCache: false,
                error: error.message
            };
        }
    }

    // Основной процесс
    async run() {
        console.log('🚀 Запуск YouTube Channel Scraper с базой данных...\n');
        
        // Показываем статистику
        const stats = await this.database.getStats();
        console.log(`📊 Статистика базы данных:`);
        console.log(`   Всего каналов: ${stats.total_channels || 0}`);
        console.log(`   Каналов с сайтами: ${stats.channels_with_website || 0}`);
        console.log(`   Проверено за последние 7 дней: ${stats.recent_channels || 0}\n`);
        
        // Сбор всех каналов по ключевым словам
        let allChannels = [];
        for (const keyword of this.config.SEARCH_KEYWORDS) {
            const channels = await this.searchChannelsByKeyword(keyword);
            allChannels = [...allChannels, ...channels];
            await this.sleep(1000);
        }
        
        console.log(`\n📊 Всего найдено уникальных каналов: ${allChannels.length}\n`);
        
        // Обработка каждого канала
        for (let i = 0; i < allChannels.length; i++) {
            const channel = allChannels[i];
            console.log(`\n[${i+1}/${allChannels.length}] Канал: ${channel.title}`);
            
            // Проверяем в базе данных, нужно ли обрабатывать
            const shouldProcess = await this.database.shouldProcessChannel(
                channel.id, 
                this.config.RECHECK_DAYS
            );
            
            if (!shouldProcess.shouldProcess) {
                console.log(`   ⏭️ Пропускаем: ${shouldProcess.reason}`);
                continue;
            }
            
            console.log(`   ✅ ${shouldProcess.reason}`);
            
            // Получаем детали канала
            const details = await this.getChannelDetails(channel.id);
            if (!details) {
                await this.sleep(500);
                continue;
            }
            
            // Получаем последнее видео
            const video = await this.getLatestVideo(channel.id);
            if (!video) {
                await this.sleep(500);
                continue;
            }
            
            // Получаем описание видео
            const videoDescription = await this.getVideoDescription(video.videoId);
            await this.sleep(500);
            
            // Извлекаем ссылки
            const channelLinks = this.extractWebsiteLinks(details.description);
            const videoLinks = this.extractWebsiteLinks(videoDescription);
            const allLinks = [...channelLinks, ...videoLinks];
            const uniqueLinks = Array.from(
                new Map(allLinks.map(link => [link.url, link])).values()
            );
            
            let primaryWebsite = null;
            let websiteData = null;
            
            // Если нашли сайты
            if (uniqueLinks.length > 0) {
                // Проверяем первый (самый приоритетный) сайт
                const primaryLink = uniqueLinks[0];
                websiteData = await this.checkWebsite(primaryLink.url, channel.id);
                
                primaryWebsite = {
                    url: primaryLink.url,
                    domain: primaryLink.domain,
                    anchor: primaryLink.anchor,
                    ...websiteData
                };
                
                console.log(`   🌐 Сайт: ${primaryLink.domain}`);
                console.log(`      Статус: ${websiteData.http_status}`);
                console.log(`      Бизнес-сайт: ${websiteData.is_business_site ? 'Да' : 'Нет'}`);
                console.log(`      Из кэша: ${websiteData.fromCache ? 'Да' : 'Нет'}`);
            }
            
            // Сохраняем информацию о канале в базу данных
            await this.database.saveChannel({
                channel_id: channel.id,
                channel_title: details.title,
                custom_url: details.customUrl,
                description: details.description.substring(0, 1000),
                subscribers: details.subscribers,
                language: details.language,
                last_video_id: video.videoId,
                website_found: uniqueLinks.length > 0,
                website_url: primaryWebsite?.url || null
            });
            
            // Сохраняем результат для CSV экспорта
            if (primaryWebsite && websiteData?.is_business_site) {
                this.results.push({
                    date: new Date().toISOString().split('T')[0],
                    channel_title: details.title,
                    channel_id: channel.id,
                    channel_url: `https://youtube.com/channel/${channel.id}`,
                    subscribers: details.subscribers,
                    last_video_title: video.title,
                    last_video_url: video.url,
                    video_published_at: video.publishedAt,
                    website_url: primaryWebsite.url,
                    website_domain: primaryWebsite.domain,
                    website_title: websiteData.title,
                    http_status: websiteData.http_status,
                    has_contact_info: websiteData.has_contact_info,
                    is_business_site: websiteData.is_business_site,
                    source_keyword: this.config.SEARCH_KEYWORDS.find(k => 
                        details.description.toLowerCase().includes(k.toLowerCase()) || 
                        details.title.toLowerCase().includes(k.toLowerCase())
                    ) || 'unknown'
                });
            }
            
            // Пауза между каналами
            await this.sleep(1500);
        }
        
        // Экспортируем результаты
        if (this.results.length > 0) {
            const csv = parse(this.results);
            fs.writeFileSync(this.config.OUTPUT_FILE, csv);
            console.log(`\n💾 CSV файл сохранен: ${this.config.OUTPUT_FILE}`);
        }
        
        // Экспортируем из базы данных
        await this.database.exportToCSV('database_export.csv');
        
        // Показываем финальную статистику
        const finalStats = await this.database.getStats();
        console.log('\n' + '='.repeat(60));
        console.log('🎉 Сбор данных завершен!');
        console.log('📊 Финальная статистика:');
        console.log(`   Всего каналов в базе: ${finalStats.total_channels || 0}`);
        console.log(`   Каналов с сайтами: ${finalStats.channels_with_website || 0}`);
        console.log(`   Обработано в этой сессии: ${this.results.length}`);
        console.log(`   Среднее кол-во подписчиков: ${Math.round(finalStats.avg_subscribers || 0)}`);
        console.log('='.repeat(60));
    }
}

// ================== ЗАПУСК СКРИПТА ==================
async function main() {
    // Проверка API ключа
    if (CONFIG.YOUTUBE_API_KEY === 'YOUR_YOUTUBE_API_KEY') {
        console.error('\n❌ ОШИБКА: Установите YouTube API ключ');
        process.exit(1);
    }
    
    console.log(`
    ============================================
    YouTube Channel Scraper с базой данных
    ============================================
    `);
    
    // Инициализация базы данных
    const database = new YouTubeScraperDatabase(CONFIG.DATABASE_FILE);
    await database.init();
    
    // Запуск скрапера
    const scraper = new YouTubeChannelScraper(CONFIG, database);
    await scraper.run();
    
    // Закрытие базы данных
    await database.close();
    console.log('\n✅ База данных закрыта');
}

// Запуск
main().catch(async (error) => {
    console.error('\n❌ Критическая ошибка:', error.message);
    console.error(error.stack);
    
    // Пытаемся закрыть базу данных даже при ошибке
    try {
        const db = new YouTubeScraperDatabase(CONFIG.DATABASE_FILE);
        await db.close();
    } catch (e) {}
    
    process.exit(1);
});