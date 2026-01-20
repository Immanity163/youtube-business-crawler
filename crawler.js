const { google } = require('googleapis');
const axios = require('axios');
const sqlite3 = require('sqlite3').verbose();
const { open } = require('sqlite');
const fs = require('fs');
const { parse } = require('json2csv');
const dns = require('dns').promises;
const util = require('util');

// ================== ЗАГРУЗКА КОНФИГУРАЦИЙ ==================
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
const SEARCH_KEYWORDS = loadConfigFile('./config_search_keywords.json');
const QUARANTINE_DOMAINS = loadConfigFile('./config_quarantine_domains.json');

// ================== КОНФИГУРАЦИЯ ==================
const CONFIG = {
    YOUTUBE_API_KEYS: API_KEYS,
    PRIORITY_ANCHORS: PRIORITY_ANCHORS,
    SEARCH_KEYWORDS: SEARCH_KEYWORDS,
    MIN_SUBSCRIBERS: 20000,
    LANGUAGE: 'en',
    MAX_CHANNELS_PER_KEYWORD: 500,
    RECHECK_DAYS: 60,
    BLACKLIST_DOMAINS: BLACKLIST_DOMAINS,
    OUTPUT_FILE: 'youtube_channels_with_websites.csv',
    DATABASE_FILE: 'youtube_scraper.db',
    MAX_CONCURRENT_CHECKS: 5,
    QUOTA_LIMIT: 10000,
    REQUEST_DELAY: 100,
    WHOIS_CHECK_ENABLED: true,
    WHOIS_TIMEOUT: 5000,
    QUARANTINE_DOMAINS: QUARANTINE_DOMAINS,
    ENABLE_QUARANTINE_CHECK: true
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
                has_whois_info BOOLEAN DEFAULT 0,
                is_business_site BOOLEAN DEFAULT 0,
                last_checked DATETIME,
                check_count INTEGER DEFAULT 0,
                channel_id TEXT,
                whois_data TEXT,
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
                    has_whois_info = COALESCE(?, has_whois_info),
                    is_business_site = COALESCE(?, is_business_site),
                    last_checked = ?,
                    check_count = check_count + 1,
                    channel_id = COALESCE(?, channel_id),
                    whois_data = COALESCE(?, whois_data)
                WHERE url = ?`,
                [
                    websiteData.http_status,
                    websiteData.title,
                    websiteData.has_contact_info ? 1 : 0,
                    websiteData.has_whois_info ? 1 : 0,
                    websiteData.is_business_site ? 1 : 0,
                    now,
                    websiteData.channel_id,
                    websiteData.whois_data,
                    websiteData.url
                ]
            );
        } else {
            await this.db.run(
                `INSERT INTO websites (
                    url, domain, http_status, title, has_contact_info,
                    has_whois_info, is_business_site, last_checked, 
                    check_count, channel_id, whois_data
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
                [
                    websiteData.url,
                    websiteData.domain,
                    websiteData.http_status,
                    websiteData.title,
                    websiteData.has_contact_info ? 1 : 0,
                    websiteData.has_whois_info ? 1 : 0,
                    websiteData.is_business_site ? 1 : 0,
                    now,
                    websiteData.channel_id,
                    websiteData.whois_data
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
                w.has_whois_info,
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

// ================== УТИЛИТЫ ДЛЯ ПРОВЕРКИ КОНТАКТОВ ==================
class ContactChecker {
    constructor() {
        this.emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
        this.phoneRegex = /(\+\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}/g;
        this.addressRegex = /\b\d{1,5}\s[\w\s]+\b(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln)/gi;
    }

    extractEmails(text) {
        if (!text) return [];
        const emails = text.match(this.emailRegex) || [];
        return [...new Set(emails)]; // Удаляем дубликаты
    }

    extractPhones(text) {
        if (!text) return [];
        const phones = text.match(this.phoneRegex) || [];
        return [...new Set(phones)];
    }

    extractAddresses(text) {
        if (!text) return [];
        const addresses = text.match(this.addressRegex) || [];
        return [...new Set(addresses)];
    }

    async checkWhois(domain) {
        try {
            console.log(`   🔍 Проверяю WHOIS для: ${domain}`);
            
            // Используем публичные WHOIS API
            const response = await axios.get(`https://www.whoisxmlapi.com/whoisserver/WhoisService`, {
                params: {
                    apiKey: 'at_2x0hRlh20WhZokvcnAY1Z8yN7hBSr', // Пример публичного ключа (может иметь ограничения)
                    domainName: domain,
                    outputFormat: 'JSON',
                    _parse: 0
                },
                timeout: CONFIG.WHOIS_TIMEOUT
            });

            if (response.data && response.data.WhoisRecord) {
                const whoisData = response.data.WhoisRecord;
                let hasContactInfo = false;
                const contactInfo = {};

                // Проверяем наличие контактной информации в WHOIS
                if (whoisData.contactEmail || whoisData.administrativeContact || whoisData.technicalContact) {
                    hasContactInfo = true;
                    if (whoisData.contactEmail) contactInfo.email = whoisData.contactEmail;
                    if (whoisData.administrativeContact) contactInfo.admin = whoisData.administrativeContact.email;
                    if (whoisData.technicalContact) contactInfo.tech = whoisData.technicalContact.email;
                }

                return {
                    hasWhoisInfo: hasContactInfo,
                    whoisData: JSON.stringify(contactInfo),
                    rawWhois: JSON.stringify(whoisData)
                };
            }
        } catch (error) {
            console.log(`   ⚠️ WHOIS проверка не удалась: ${error.message}`);
            // Пробуем альтернативный метод - DNS MX записи
            return await this.checkDNSRecords(domain);
        }
        
        return { hasWhoisInfo: false, whoisData: null };
    }

    async checkDNSRecords(domain) {
        try {
            // Проверяем MX записи (почтовые серверы)
            const mxRecords = await dns.resolveMx(domain).catch(() => []);
            
            // Проверяем TXT записи (часто содержат контактную информацию)
            const txtRecords = await dns.resolveTxt(domain).catch(() => []);
            
            const hasDNSInfo = mxRecords.length > 0;
            const dnsData = {
                mxRecords: mxRecords,
                txtRecords: txtRecords.flat()
            };

            // Ищем email в TXT записях
            let foundEmail = null;
            for (const txt of dnsData.txtRecords) {
                const emails = this.extractEmails(txt);
                if (emails.length > 0) {
                    foundEmail = emails[0];
                    break;
                }
            }

            return {
                hasWhoisInfo: hasDNSInfo || !!foundEmail,
                whoisData: JSON.stringify({
                    hasMX: mxRecords.length > 0,
                    emailFromTXT: foundEmail,
                    txtRecordsCount: txtRecords.length
                })
            };
        } catch (error) {
            console.log(`   ⚠️ DNS проверка не удалась: ${error.message}`);
            return { hasWhoisInfo: false, whoisData: null };
        }
    }

    async checkDomainAge(domain) {
        try {
            // Простая проверка через whois без API
            const response = await axios.get(`https://www.whois.com/whois/${domain}`, {
                timeout: 3000,
                headers: {
                    'User-Agent': 'Mozilla/5.0'
                }
            });

            const html = response.data;
            // Ищем дату создания в типичных whois данных
            const creationDateMatch = html.match(/Creation Date:\s*(\d{4}-\d{2}-\d{2})/i) ||
                                    html.match(/Registered on:\s*(\d{4}-\d{2}-\d{2})/i) ||
                                    html.match(/Domain Create Date:\s*(\d{4}-\d{2}-\d{2})/i);

            if (creationDateMatch) {
                const creationDate = new Date(creationDateMatch[1]);
                const now = new Date();
                const ageInYears = (now - creationDate) / (1000 * 60 * 60 * 24 * 365);
                
                return {
                    isOldDomain: ageInYears > 1, // Домен старше 1 года
                    ageYears: Math.round(ageInYears * 10) / 10,
                    creationDate: creationDateMatch[1]
                };
            }
        } catch (error) {
            // Игнорируем ошибки
        }
        
        return { isOldDomain: false, ageYears: null, creationDate: null };
    }
}

// ================== ОСНОВНОЙ КЛАСС СКРАПЕРА ==================
class YouTubeChannelScraper {
    constructor(config, database, apiKeyManager) {
        this.config = config;
        this.database = database;
        this.apiKeyManager = apiKeyManager;
        this.results = [];
        this.failedWebsites = [];
        this.processedChannels = new Set();
        this.quotaUsed = 0;
        this.channelsProcessed = 0;
        this.contactChecker = new ContactChecker();
        this.quarantineWebsites = [];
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
            'WHOIS информация': result.has_whois_info,
            'Бизнес-сайт': result.is_business_site,
            'Возраст домена': result.domain_age,
            'Ключевое слово': result.source_keyword
        }));

        const csv = parse(structuredResults, {
            fields: [
                'Дата',
                'Название канала', 
                'Ссылка на последнее видео',
                'Сайт',
                'Контактная информация',
                'WHOIS информация',
                'Бизнес-сайт',
                'Возраст домена',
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
        const successfulCount = this.results.length;
        const failedCount = this.failedWebsites.length;
        const totalChecked = successfulCount + failedCount;
        
        const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8">
            <title>YouTube Channels Report</title>
            <style>
                body { font-family: Arial, sans-serif; margin: 40px; }
                h1, h2, h3 { color: #333; }
                .summary { 
                    background-color: #f5f5f5; 
                    padding: 20px; 
                    border-radius: 10px;
                    margin-bottom: 30px;
                }
                .summary-item { 
                    display: inline-block; 
                    margin-right: 30px; 
                    font-weight: bold; 
                }
                .success { color: #2e7d32; }
                .warning { color: #ed6c02; }
                .error { color: #d32f2f; }
                table { 
                    border-collapse: collapse; 
                    width: 100%; 
                    margin-bottom: 40px;
                }
                th, td { 
                    border: 1px solid #ddd; 
                    padding: 12px; 
                    text-align: left; 
                    vertical-align: top;
                }
                th { 
                    background-color: #f2f2f2; 
                    position: sticky;
                    top: 0;
                }
                tr:nth-child(even) { background-color: #f9f9f9; }
                .business-site { background-color: #e8f5e8; }
                .has-contact { background-color: #e3f2fd; }
                .has-whois { background-color: #fff3cd; }
                .old-domain { background-color: #e1f5fe; }
                .failed-site { background-color: #ffebee; }
                .error-cell { color: #d32f2f; font-weight: bold; }
                .timestamp { color: #666; font-size: 0.9em; }
                a { color: #1976d2; text-decoration: none; }
                a:hover { text-decoration: underline; }
                .section-divider { 
                    border-top: 2px solid #ccc; 
                    margin: 40px 0; 
                    padding-top: 20px;
                }
                .tab-container {
                    margin-bottom: 20px;
                }
                .tab {
                    display: inline-block;
                    padding: 10px 20px;
                    background-color: #f1f1f1;
                    cursor: pointer;
                    border-radius: 5px 5px 0 0;
                    margin-right: 5px;
                }
                .tab.active {
                    background-color: #1976d2;
                    color: white;
                }
                .tab-content {
                    display: none;
                }
                .tab-content.active {
                    display: block;
                }
                .copy-btn {
                    background-color: #4CAF50;
                    color: white;
                    padding: 5px 10px;
                    border: none;
                    border-radius: 3px;
                    cursor: pointer;
                    margin-left: 10px;
                    font-size: 0.9em;
                }
                .copy-btn:hover {
                    background-color: #45a049;
                }
                .tooltip {
                    position: relative;
                    display: inline-block;
                    border-bottom: 1px dotted black;
                }
                .tooltip .tooltiptext {
                    visibility: hidden;
                    width: 300px;
                    background-color: #555;
                    color: #fff;
                    text-align: center;
                    border-radius: 6px;
                    padding: 5px;
                    position: absolute;
                    z-index: 1;
                    bottom: 125%;
                    left: 50%;
                    margin-left: -150px;
                    opacity: 0;
                    transition: opacity 0.3s;
                }
                .tooltip:hover .tooltiptext {
                    visibility: visible;
                    opacity: 1;
                }
            </style>
            <script>
                function showTab(tabName) {
                    const tabContents = document.querySelectorAll('.tab-content');
                    tabContents.forEach(content => {
                        content.classList.remove('active');
                    });
                    
                    document.getElementById(tabName).classList.add('active');
                    
                    const tabs = document.querySelectorAll('.tab');
                    tabs.forEach(tab => {
                        tab.classList.remove('active');
                        if (tab.getAttribute('onclick').includes(tabName)) {
                            tab.classList.add('active');
                        }
                    });
                }
                
                function copyToClipboard(text, button) {
                    navigator.clipboard.writeText(text).then(() => {
                        const originalText = button.textContent;
                        button.textContent = 'Скопировано!';
                        button.style.backgroundColor = '#2e7d32';
                        setTimeout(() => {
                            button.textContent = originalText;
                            button.style.backgroundColor = '#4CAF50';
                        }, 2000);
                    });
                }
                
                function toggleAllFailedSites() {
                    const checkboxes = document.querySelectorAll('.failed-site-checkbox');
                    const toggleAll = document.getElementById('toggleAllFailed');
                    const isChecked = toggleAll.checked;
                    
                    checkboxes.forEach(checkbox => {
                        checkbox.checked = isChecked;
                    });
                    
                    updateFailedCount();
                }
                
                function updateFailedCount() {
                    const checkboxes = document.querySelectorAll('.failed-site-checkbox:checked');
                    document.getElementById('selectedCount').textContent = checkboxes.length;
                }
                
                function copySelectedFailedSites() {
                    const selectedSites = [];
                    const checkboxes = document.querySelectorAll('.failed-site-checkbox:checked');
                    
                    checkboxes.forEach(checkbox => {
                        const row = checkbox.closest('tr');
                        const siteUrl = row.querySelector('td:nth-child(2) a').href;
                        const channel = row.querySelector('td:nth-child(3)').textContent;
                        const error = row.querySelector('td:nth-child(5)').textContent;
                        selectedSites.push(\`\${siteUrl} | Канал: \${channel} | Ошибка: \${error}\`);
                    });
                    
                    if (selectedSites.length > 0) {
                        copyToClipboard(selectedSites.join('\\n'), document.getElementById('copySelectedBtn'));
                    } else {
                        alert('Выберите хотя бы один сайт для копирования');
                    }
                }
                
                document.addEventListener('DOMContentLoaded', function() {
                    showTab('successful-sites');
                    updateFailedCount();
                });
            </script>
        </head>
        <body>
            <h1>📊 YouTube Channels Report</h1>
            <div class="summary">
                <div class="summary-item">
                    <span class="success">✅ Успешные сайты:</span> ${successfulCount}
                </div>
                <div class="summary-item">
                    <span class="error">❌ Сайты с ошибками:</span> ${failedCount}
                </div>
                <div class="summary-item">
                    <span class="warning">📈 Всего проверено:</span> ${totalChecked}
                </div>
                <div class="summary-item">
                    <span class="warning">🔍 WHOIS проверок:</span> ${this.results.filter(r => r.has_whois_info === 'Да').length}
                </div>
                <div class="summary-item timestamp">
                    📅 Отчет создан: ${new Date().toLocaleString()}
                </div>
            </div>
            
            <div class="tab-container">
                <div class="tab active" onclick="showTab('successful-sites')">
                    ✅ Успешные сайты (${successfulCount})
                </div>
                <div class="tab" onclick="showTab('failed-sites')">
                    ❌ Сайты с ошибками (${failedCount})
                </div>
                <div class="tab" onclick="showTab('statistics')">
                    📊 Статистика
                </div>
            </div>
            
            <!-- Вкладка успешных сайтов -->
            <div id="successful-sites" class="tab-content active">
                <h2>✅ Успешно проверенные сайты</h2>
                ${successfulCount > 0 ? `
                <table>
                    <tr>
                        <th>Дата</th>
                        <th>Название канала</th>
                        <th>Последнее видео</th>
                        <th>Сайт</th>
                        <th>Контакты</th>
                        <th>WHOIS</th>
                        <th>Бизнес-сайт</th>
                        <th>Возраст домена</th>
                        <th>Ключевое слово</th>
                    </tr>
                    ${this.results.map(result => `
                    <tr class="${result.is_business_site === 'Да' ? 'business-site' : ''} 
                               ${result.has_contact_info === 'Да' ? 'has-contact' : ''}
                               ${result.has_whois_info === 'Да' ? 'has-whois' : ''}
                               ${result.domain_age && parseFloat(result.domain_age) > 1 ? 'old-domain' : ''}">
                        <td>${result.date}</td>
                        <td>${result.channel_title}</td>
                        <td><a href="${result.last_video_url}" target="_blank">Ссылка</a></td>
                        <td><a href="${result.website_url}" target="_blank">${result.website_url}</a></td>
                        <td>${result.has_contact_info}</td>
                        <td>${result.has_whois_info}</td>
                        <td>${result.is_business_site}</td>
                        <td>${result.domain_age || 'Неизвестно'}</td>
                        <td>${result.source_keyword}</td>
                    </tr>
                    `).join('')}
                </table>
                ` : '<p>Нет успешно проверенных сайтов</p>'}
            </div>
            
            <!-- Вкладка сайтов с ошибками -->
            <div id="failed-sites" class="tab-content">
                <h2>❌ Сайты с ошибками при проверке</h2>
                ${failedCount > 0 ? `
                <div style="margin-bottom: 20px; padding: 15px; background-color: #fff3cd; border-radius: 5px;">
                    <p><strong>⚠️ Внимание:</strong> Эти сайты не удалось проверить автоматически (таймаут, недоступность и т.д.).</p>
                    <p>Рекомендуется проверить их вручную.</p>
                    <p>
                        <input type="checkbox" id="toggleAllFailed" onchange="toggleAllFailedSites()">
                        <label for="toggleAllFailed">Выбрать все</label>
                        <button class="copy-btn" id="copySelectedBtn" onclick="copySelectedFailedSites()">
                            Копировать выбранные (<span id="selectedCount">0</span>)
                        </button>
                    </p>
                </div>
                
                <table>
                    <tr>
                        <th width="30px"><input type="checkbox" id="toggleAllHeader" onchange="toggleAllFailedSites()"></th>
                        <th>URL сайта</th>
                        <th>Канал YouTube</th>
                        <th>Код ответа</th>
                        <th>Ошибка</th>
                        <th>Время проверки</th>
                    </tr>
                    ${this.failedWebsites.map((site, index) => `
                    <tr class="failed-site">
                        <td><input type="checkbox" class="failed-site-checkbox" onchange="updateFailedCount()"></td>
                        <td>
                            <a href="${site.url}" target="_blank">${site.url}</a>
                            <button class="copy-btn" onclick="copyToClipboard('${site.url}', this)">Копировать URL</button>
                        </td>
                        <td>${site.channel_title || 'Неизвестно'}</td>
                        <td class="error-cell">${site.http_status || 'N/A'}</td>
                        <td class="error-cell">${site.error || 'Неизвестная ошибка'}</td>
                        <td class="timestamp">${site.timestamp || new Date().toLocaleString()}</td>
                    </tr>
                    `).join('')}
                </table>
                
                <div style="margin-top: 20px; padding: 15px; background-color: #e8f5e8; border-radius: 5px;">
                    <h3>📋 Список для ручной проверки:</h3>
                    <ol>
                        ${this.failedWebsites.map(site => `<li><a href="${site.url}" target="_blank">${site.url}</a> - ${site.error || 'Ошибка'}</li>`).join('')}
                    </ol>
                    <button class="copy-btn" onclick="copyToClipboard(this.failedWebsites.map(s => s.url).join('\\n'), this)">
                        Копировать все URL
                    </button>
                </div>
                ` : '<p>Нет сайтов с ошибками проверки</p>'}
            </div>
            
            <!-- Вкладка статистики -->
            <div id="statistics" class="tab-content">
                <h2>📊 Статистика выполнения</h2>
                <table>
                    <tr>
                        <th>Метрика</th>
                        <th>Значение</th>
                        <th>Процент</th>
                    </tr>
                    <tr>
                        <td>Обработано каналов</td>
                        <td>${this.channelsProcessed}</td>
                        <td>100%</td>
                    </tr>
                    <tr>
                        <td>Найдено сайтов</td>
                        <td>${successfulCount}</td>
                        <td>${totalChecked > 0 ? Math.round((successfulCount / totalChecked) * 100) : 0}%</td>
                    </tr>
                    <tr>
                        <td>Сайтов с ошибками</td>
                        <td>${failedCount}</td>
                        <td>${totalChecked > 0 ? Math.round((failedCount / totalChecked) * 100) : 0}%</td>
                    </tr>
                    <tr>
                        <td>С контактной информацией</td>
                        <td>${this.results.filter(r => r.has_contact_info === 'Да').length}</td>
                        <td>${successfulCount > 0 ? Math.round((this.results.filter(r => r.has_contact_info === 'Да').length / successfulCount) * 100) : 0}%</td>
                    </tr>
                    <tr>
                        <td>С WHOIS информацией</td>
                        <td>${this.results.filter(r => r.has_whois_info === 'Да').length}</td>
                        <td>${successfulCount > 0 ? Math.round((this.results.filter(r => r.has_whois_info === 'Да').length / successfulCount) * 100) : 0}%</td>
                    </tr>
                    <tr>
                        <td>Домены старше 1 года</td>
                        <td>${this.results.filter(r => r.domain_age && parseFloat(r.domain_age) > 1).length}</td>
                        <td>${successfulCount > 0 ? Math.round((this.results.filter(r => r.domain_age && parseFloat(r.domain_age) > 1).length / successfulCount) * 100) : 0}%</td>
                    </tr>
                </table>
                
                <h3 style="margin-top: 40px;">📈 Распределение по ключевым словам</h3>
                <table>
                    <tr>
                        <th>Ключевое слово</th>
                        <th>Количество каналов</th>
                        <th>Процент</th>
                    </tr>
                    ${(() => {
                        const keywordStats = {};
                        this.results.forEach(result => {
                            const keyword = result.source_keyword || 'unknown';
                            keywordStats[keyword] = (keywordStats[keyword] || 0) + 1;
                        });
                        
                        return Object.entries(keywordStats).map(([keyword, count]) => `
                            <tr>
                                <td>${keyword}</td>
                                <td>${count}</td>
                                <td>${Math.round((count / successfulCount) * 100)}%</td>
                            </tr>
                        `).join('');
                    })()}
                </table>
            </div>
            
            <div class="section-divider"></div>
            
            <div style="font-size: 0.9em; color: #666; text-align: center;">
                <p>Отчет создан автоматически YouTube Channel Scraper</p>
            </div>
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
                
                // Проверяем черный список
                const isBlacklisted = this.config.BLACKLIST_DOMAINS.some(blacklisted => 
                    domain.includes(blacklisted.toLowerCase())
                );
                
                // Проверяем карантинный список
                const isQuarantined = this.config.QUARANTINE_DOMAINS.some(quarantined => 
                    domain.includes(quarantined.toLowerCase())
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
                        priority: isPriority,
                        isQuarantined: isQuarantined // Добавляем флаг карантина
                    });
                }
            } catch (e) {}
        });
        
        // Сортируем: сначала приоритетные, потом обычные, потом карантинные
        return filteredLinks.sort((a, b) => {
            if (a.isQuarantined !== b.isQuarantined) {
                return a.isQuarantined ? 1 : -1;
            }
            return (b.priority ? 1 : 0) - (a.priority ? 1 : 0);
        });
    }

    extractAnchorText(text, url) {
        const index = text.indexOf(url);
        const start = Math.max(0, index - 30);
        const end = Math.min(text.length, index + url.length + 30);
        return text.substring(start, end).replace(/\n/g, ' ').trim();
    }

    async checkWebsitesBatch(links, channelId = null, channelTitle = null) {
        const results = [];
        const promises = [];
        
        for (let i = 0; i < links.length && i < this.config.MAX_CONCURRENT_CHECKS; i++) {
            promises.push(this.checkWebsite(links[i].url, channelId, channelTitle));
        }
        
        const batchResults = await Promise.all(promises);
        results.push(...batchResults);
        
        return results;
    }

    async checkWebsite(url, channelId = null, channelTitle = null) {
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
                timeout: 8000, // Увеличиваем таймаут
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
                maxRedirects: 5
            });

            const $ = require('cheerio').load(response.data);
            const title = $('title').text() || '';
            const h1 = $('h1').first().text() || '';
            const fullText = $('body').text();
            
            // Ищем контакты на странице
            const emails = this.contactChecker.extractEmails(fullText);
            const phones = this.contactChecker.extractPhones(fullText);
            const addresses = this.contactChecker.extractAddresses(fullText);
            
            const hasContactInfo = $('a[href*="mailto:"]').length > 0 || 
                                  $('a[href*="tel:"]').length > 0 ||
                                  $('a:contains("contact")').length > 0 ||
                                  $('a:contains("Contact")').length > 0 ||
                                  emails.length > 0 ||
                                  phones.length > 0;
            
            const isBusinessSite = !title.includes('Linktree') &&
                                 !title.includes('linktr.ee') &&
                                 title.length > 5 &&
                                 (h1.length > 3 || hasContactInfo);

            // Проверяем WHOIS информацию
            let hasWhoisInfo = false;
            let whoisData = null;
            let domainAge = null;
            
            if (this.config.WHOIS_CHECK_ENABLED) {
                try {
                    const domain = new URL(url).hostname;
                    const domainInfo = await this.contactChecker.checkDomainAge(domain);
                    
                    if (domainInfo.creationDate) {
                        domainAge = domainInfo.ageYears;
                    }
                    
                    // Проверяем WHOIS только для бизнес-сайтов
                    if (isBusinessSite && !domain.includes('wordpress.com') && !domain.includes('blogspot.com')) {
                        const whoisResult = await this.contactChecker.checkWhois(domain);
                        hasWhoisInfo = whoisResult.hasWhoisInfo;
                        whoisData = whoisResult.whoisData;
                    }
                } catch (whoisError) {
                    console.log(`   ⚠️ WHOIS проверка пропущена: ${whoisError.message}`);
                }
            }

            const websiteData = {
                url: url,
                domain: new URL(url).hostname,
                http_status: response.status,
                title: title.substring(0, 200),
                has_contact_info: hasContactInfo,
                has_whois_info: hasWhoisInfo,
                is_business_site: isBusinessSite,
                channel_id: channelId,
                whois_data: whoisData
            };

            await this.database.saveWebsite(websiteData);

            return {
                ...websiteData,
                fromCache: false,
                emails: emails,
                phones: phones,
                addresses: addresses,
                domain_age: domainAge
            };

        } catch (error) {
            console.log(`   ❌ Ошибка проверки сайта: ${error.message}`);
            
            // Сохраняем информацию о сайте с ошибкой
            const errorData = {
                url: url,
                channel_id: channelId,
                channel_title: channelTitle,
                http_status: error.response?.status || 0,
                error: error.message,
                timestamp: new Date().toISOString(),
                is_timeout: error.code === 'ECONNABORTED' || error.message.includes('timeout')
            };
            
            // Добавляем в массив для отчета
            this.failedWebsites.push(errorData);
            
            const websiteData = {
                url: url,
                domain: new URL(url).hostname,
                http_status: error.response?.status || 0,
                title: '',
                has_contact_info: false,
                has_whois_info: false,
                is_business_site: false,
                channel_id: channelId,
                whois_data: null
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
        console.log(`📁 Загружено ключевых слов: ${this.config.SEARCH_KEYWORDS.length}`);
        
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
                    const websiteResults = await this.checkWebsitesBatch(uniqueLinks, channel.id, channel.title);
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
                        console.log(`      Бизнес-сайт: Да, Контакты: ${websiteData.has_contact_info ? 'Да' : 'Нет'}, Из кэша: ${websiteData.fromCache ? 'Да' : 'Нет'}`);
                        
                        if (websiteData.has_whois_info) {
                            console.log(`      WHOIS информация: Да`);
                        }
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
                        has_whois_info: websiteData.has_whois_info ? 'Да' : 'Нет',
                        is_business_site: 'Да',
                        domain_age: websiteData.domain_age ? `${websiteData.domain_age} лет` : null,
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
        console.log(`   Сайтов с ошибками: ${this.failedWebsites.length}`);
        
        if (this.failedWebsites.length > 0) {
            console.log('\n⚠️  Сайты с ошибками (требуют ручной проверки):');
            const timeouts = this.failedWebsites.filter(site => site.is_timeout);
            const otherErrors = this.failedWebsites.filter(site => !site.is_timeout);
            
            if (timeouts.length > 0) {
                console.log(`   Таймауты (${timeouts.length}):`);
                timeouts.forEach(site => {
                    console.log(`     - ${site.url}`);
                });
            }
            
            if (otherErrors.length > 0) {
                console.log(`   Другие ошибки (${otherErrors.length}):`);
                otherErrors.forEach(site => {
                    console.log(`     - ${site.url} (${site.error})`);
                });
            }
            
            console.log(`\n   Полный список сохранен в report.html во вкладке "Сайты с ошибками"`);
        }
        
        console.log(`   Использовано API ключей: ${apiStats.totalKeys}`);
        console.log('='.repeat(60));
        
        return {
            channelsProcessed: this.channelsProcessed,
            websitesFound: this.results.length,
            websitesFailed: this.failedWebsites.length,
            apiKeysUsed: apiStats.totalKeys,
            quotas: apiStats.quotas
        };
    }
}

// ================== ЗАПУСК СКРИПТА ==================
async function main() {
    if (CONFIG.YOUTUBE_API_KEYS.length === 0 || CONFIG.YOUTUBE_API_KEYS[0] === 'YOUR_YOUTUBE_API_KEY') {
        console.error('\n❌ ОШИБКА: Установите YouTube API ключи в config_api_keys.json');
        console.error('Пример: ["ключ1", "ключ2", "ключ3"]');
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

### 1. config_api_keys.json
Список YouTube API ключей.
Формат: JSON массив строк.

Пример:
[
  "AIzaSyD...ваш_ключ_1",
  "AIzaSyB...ваш_ключ_2",
  "AIzaSyC...ваш_ключ_3"
]

### 2. config_search_keywords.json
Список ключевых слов для поиска каналов.
Формат: JSON массив строк.

Пример:
[
  "cottage",
  "ремесло",
  "handmade",
  "крафт"
]

### 3. config_priority_anchors.json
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

### 4. config_blacklist_domains.json  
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
- API ключей: ${CONFIG.YOUTUBE_API_KEYS.length}
- Ключевых слов поиска: ${CONFIG.SEARCH_KEYWORDS.length}
- Приоритетных анкоров: ${CONFIG.PRIORITY_ANCHORS.length}
- Доменов в черном списке: ${CONFIG.BLACKLIST_DOMAINS.length}
- WHOIS проверка: ${CONFIG.WHOIS_CHECK_ENABLED ? 'Включена' : 'Выключена'}

## 🔍 Проверка контактов:
Система проверяет:
1. Контактные данные на странице (email, телефоны, адреса)
2. WHOIS информацию (административные контакты)
3. DNS записи (MX записи для email)
4. Возраст домена

Сайты с ошибками сохраняются в отдельную вкладку в report.html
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