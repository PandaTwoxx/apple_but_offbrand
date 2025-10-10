// This script requires the 'express' and 'ws' packages.
// Install them using: npm install express ws

const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const fsWatch = require('fs'); // Use non-promises version for watching
const https = require('https'); 
const ws = require('ws'); // New: Import WebSocket library

const app = express();
const PORT = 80;
const STATIC_DIR = path.join(__dirname, 'static');

// --- Configuration ---
const ROOT_TARGET_DOMAIN = 'geometry-lessons.github.io'; 
const DEFAULT_SUBDOMAIN = 'www';

// Define the subdomains to handle and their path prefix mapping (e.g., /_store_/ -> store.apple.com)
const SUBDOMAIN_MAP = {
    'www': 'www',
    'geometry-lessons': 'geometry-lessons',
    'store': 'store',
    'support': 'support',
    'imgs': 'imgs',
    'developer': 'developer',
    'builds': 'builds',
    'cza': 'cza',
    'model': 'model',
    // Add more subdomains here if needed (e.g., 'developer': 'developer')
};
// ---------------------

// --- PRODUCTION CHECK ---
// Determine if we are running in development mode (watcher enabled)
const IS_DEV_MODE = !process.argv.includes('--production') && process.env.NODE_ENV !== 'production';

// WebSocket setup variables
let sockets = [];
let wss = null;

// --- Helper: Broadcast Reload Signal ---
function broadcastReload() {
    sockets.forEach(socket => {
        if (socket.readyState === ws.OPEN) {
            socket.send('reload');
        }
    });
}

// --- Hot Reload / File Watcher Setup ---
function setupWatcher() {
    if (!IS_DEV_MODE) {
        console.log('[Watcher] Disabled in production mode.');
        return;
    }

    try {
        // Watch the static directory for changes. 
        fsWatch.watch(STATIC_DIR, { encoding: 'utf8' }, (eventType, filename) => {
            if (filename) {
                console.log(`\n[Watcher] File change detected (${eventType}): ${filename}. Broadcasting reload signal.`);
                broadcastReload(); // Broadcast the signal
            }
        });
        console.log(`[Watcher] Watching static directory for file changes...`);
    } catch (error) {
        // Handle platform error if watching fails.
        console.warn(`Warning: Could not set up file watcher:`, error.message);
    }
}

// --- Startup Check ---
// Ensure the static directory exists before starting the server
fs.mkdir(STATIC_DIR, { recursive: true })
  .then(() => {
      console.log(`Static directory created at: ${STATIC_DIR}`);
      setupWatcher(); // Setup watcher conditionally
  })
  .catch(err => console.error('Warning: Could not create static directory:', err));

/**
 * Custom logger function
 * @param {string} source - 'LOCAL' or 'PROXY'
 * @param {number} status - HTTP status code
 * @param {string} clientIp - Client IP address
 * @param {string} serverAddr - Server IP address (or Domain for proxy)
 * @param {string} url - Request URL
 * @param {string} [message=''] - Optional extra message
 */
function logRequest(source, status, clientIp, serverAddr, url, message = '') {
    // Log format: [SOURCE] STATUS | Client: CLIENT_IP | Server: SERVER_ADDR | URL: URL (Message)
    const logMessage = `[${source}] ${status} | Client: ${clientIp} | Server: ${serverAddr} | URL: ${url} ${message}`;
    
    // Use coloring for better readability
    const colorCode = 
        status >= 500 ? '\x1b[31m' : // Red for 5xx
        status >= 400 ? '\x1b[33m' : // Yellow for 4xx
        status >= 200 ? '\x1b[32m' : // Green for 2xx
        '\x1b[0m'; // Default
    
    console.log(`${colorCode}${logMessage}\x1b[0m`);
}

/**
 * Sleep function for retry delays
 * @param {number} ms - Milliseconds to sleep
 */
function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Retry logic with exponential backoff
 * @param {Function} fn - Function to retry
 * @param {number} maxRetries - Maximum number of retries
 * @param {number} baseDelay - Base delay in milliseconds
 */
async function retryWithBackoff(fn, maxRetries = 3, baseDelay = 1000) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await fn();
        } catch (error) {
            if (attempt === maxRetries) {
                throw error; // Last attempt failed
            }
            
            const delay = baseDelay * Math.pow(2, attempt);
            console.log(`Attempt ${attempt + 1} failed, retrying in ${delay}ms...`);
            await sleep(delay);
        }
    }
}

/**
 * Rewrite URLs in content to use proxy paths
 * @param {string} content - The content to rewrite
 * @param {string} rootDomain - The root domain (e.g., crazygames.com)
 * @param {object} subdomainMap - Map of prefixes to subdomains
 * @param {string} defaultSubdomain - Default subdomain for root domain
 * @returns {string} - Rewritten content
 */
function rewriteUrlsInContent(content, rootDomain, subdomainMap, defaultSubdomain) {
    let rewrittenContent = content;
    
    // REWRITE 1: Handle the full subdomain with various protocols
    for (const prefix in subdomainMap) {
        const subdomain = subdomainMap[prefix];
        const fullDomain = `${subdomain}.${rootDomain}`;
        const escapedDomain = fullDomain.replace(/\./g, '\\.');
        
        // Pattern 1: https://domain.com/ or http://domain.com/
        const httpsRegex = new RegExp(`https?:\\/\\/${escapedDomain}\\/`, 'gi');
        rewrittenContent = rewrittenContent.replace(httpsRegex, `/_${prefix}_/`);
        
        // Pattern 2: //domain.com/ (protocol-relative URLs)
        const protocolRelativeRegex = new RegExp(`\\/\\/${escapedDomain}\\/`, 'gi');
        rewrittenContent = rewrittenContent.replace(protocolRelativeRegex, `/_${prefix}_/`);
        
        // Pattern 3: https://domain.com or http://domain.com (without trailing slash)
        const httpsBareRegex = new RegExp(`https?:\\/\\/${escapedDomain}(?![\\/\\w])`, 'gi');
        rewrittenContent = rewrittenContent.replace(httpsBareRegex, `/_${prefix}_`);
        
        // Pattern 4: //domain.com (protocol-relative without trailing slash)
        const protocolRelativeBareRegex = new RegExp(`\\/\\/${escapedDomain}(?![\\/\\w])`, 'gi');
        rewrittenContent = rewrittenContent.replace(protocolRelativeBareRegex, `/_${prefix}_`);
        
        // Pattern 5: domain.com/ (bare domain with trailing slash)
        const bareDomainWithSlashRegex = new RegExp(`\\b${escapedDomain}\\/`, 'gi');
        rewrittenContent = rewrittenContent.replace(bareDomainWithSlashRegex, `/_${prefix}_/`);
        
        // Pattern 6: domain.com (bare domain without trailing slash, but not part of another domain)
        const bareDomainRegex = new RegExp(`\\b${escapedDomain}(?![\\/\\w])`, 'gi');
        rewrittenContent = rewrittenContent.replace(bareDomainRegex, `/_${prefix}_`);
    }
    
    // REWRITE 2: Handle the bare ROOT domain
    const escapedRootDomain = rootDomain.replace(/\./g, '\\.');
    
    // Pattern 1: https://crazygames.com/ or http://crazygames.com/
    const rootHttpsRegex = new RegExp(`https?:\\/\\/${escapedRootDomain}\\/`, 'gi');
    rewrittenContent = rewrittenContent.replace(rootHttpsRegex, `/_${defaultSubdomain}_/`);
    
    // Pattern 2: //crazygames.com/ (protocol-relative)
    const rootProtocolRelativeRegex = new RegExp(`\\/\\/${escapedRootDomain}\\/`, 'gi');
    rewrittenContent = rewrittenContent.replace(rootProtocolRelativeRegex, `/_${defaultSubdomain}_/`);
    
    // Pattern 3: https://crazygames.com or http://crazygames.com (without trailing slash)
    const rootHttpsBareRegex = new RegExp(`https?:\\/\\/${escapedRootDomain}(?![\\/\\w])`, 'gi');
    rewrittenContent = rewrittenContent.replace(rootHttpsBareRegex, `/_${defaultSubdomain}_`);
    
    // Pattern 4: //crazygames.com (protocol-relative without trailing slash)
    const rootProtocolRelativeBareRegex = new RegExp(`\\/\\/${escapedRootDomain}(?![\\/\\w])`, 'gi');
    rewrittenContent = rewrittenContent.replace(rootProtocolRelativeBareRegex, `/_${defaultSubdomain}_`);
    
    // Pattern 5: crazygames.com/ (bare domain with trailing slash)
    const rootBareWithSlashRegex = new RegExp(`\\b${escapedRootDomain}\\/`, 'gi');
    rewrittenContent = rewrittenContent.replace(rootBareWithSlashRegex, `/_${defaultSubdomain}_/`);
    
    // Pattern 6: crazygames.com (bare domain without trailing slash)
    const rootBareRegex = new RegExp(`\\b${escapedRootDomain}(?![\\/\\w])`, 'gi');
    rewrittenContent = rewrittenContent.replace(rootBareRegex, `/_${defaultSubdomain}_`);
    
    return rewrittenContent;
}


// Middleware to handle all incoming requests
app.use(async (req, res) => {
    // Handle CORS preflight requests
    if (req.method === 'OPTIONS') {
        res.header('Access-Control-Allow-Origin', '*');
        res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
        res.header('Access-Control-Allow-Credentials', 'true');
        res.status(200).end();
        return;
    }
    
    // Get client and server IP addresses
    const clientIp = req.ip || req.connection.remoteAddress;
    const localServerIp = req.socket.localAddress;
    
    // The original path requested by the client (used for local file lookup)
    const originalRequestPath = req.path;

    // --- Subdomain Path Routing Logic ---
    let targetSubdomain = DEFAULT_SUBDOMAIN;
    let targetPathForProxy = originalRequestPath; // Default: use the full path

    // Check for the pattern /_subdomain_/ at the start of the path
    const subdomainMatch = originalRequestPath.match(/^\/_(.+?)_(\/.*|$)/i);
    
    if (subdomainMatch) {
        const requestedPrefix = subdomainMatch[1].toLowerCase(); 
        const remainingPath = subdomainMatch[2]; 

        if (SUBDOMAIN_MAP[requestedPrefix]) {
            targetSubdomain = SUBDOMAIN_MAP[requestedPrefix];
            targetPathForProxy = remainingPath || '/'; // Use the path after the prefix
        }
    }

    const effectiveTargetDomain = `${targetSubdomain}.${ROOT_TARGET_DOMAIN}`;
    // End Subdomain Logic
    
    // Clean the original request path for local file lookup
    let staticFilePath = null;

    if (originalRequestPath === '/') {
        staticFilePath = path.join(STATIC_DIR, 'index.html');
    } else {
        let cleanPath = originalRequestPath.substring(1);
        if (!path.extname(cleanPath) && cleanPath.indexOf('.') === -1) {
            cleanPath += '.html';
        }
        staticFilePath = path.join(STATIC_DIR, cleanPath);
    }

    // 1. CHECK FOR LOCAL STATIC FILE
    try {
        await fs.access(staticFilePath, fs.constants.F_OK);
        
        const fileExt = path.extname(staticFilePath).toLowerCase();
        
        if (fileExt === '.html') {
            let htmlContent = await fs.readFile(staticFilePath, 'utf8');

            // --- Hot Reload Script Injection (Conditional) ---
            if (IS_DEV_MODE) {
                const reloadScript = `
                    <script>
                        const socket = new WebSocket('ws://' + window.location.host);
                        socket.onmessage = (event) => {
                            if (event.data === 'reload') {
                                console.log('[HMR] File changed. Reloading page...');
                                window.location.reload();
                            }
                        };
                        socket.onclose = () => console.log('[HMR] Server disconnected.');
                        socket.onerror = (e) => console.error('[HMR] WebSocket error:', e);
                    </script>`;
                if (htmlContent.includes('</body>')) {
                    htmlContent = htmlContent.replace('</body>', `${reloadScript}</body>`);
                } else {
                    htmlContent += reloadScript;
                }
            }

            res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(htmlContent) });
            res.end(htmlContent);
            logRequest('LOCAL', 200, clientIp, localServerIp, req.originalUrl, `(File: ${path.basename(staticFilePath)})`);
            return;

        } else {
            res.sendFile(staticFilePath, (err) => {
                if (err) {
                    res.status(500).send('Error serving static file.');
                    logRequest('LOCAL', 500, clientIp, localServerIp, req.originalUrl, `(Error: ${err.code})`);
                } else {
                    logRequest('LOCAL', 200, clientIp, localServerIp, req.originalUrl, `(File: ${path.basename(staticFilePath)})`);
                }
            });
            return;
        }

    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.error('FS Error during static file check:', error);
        }

        // 2. PROXY TO TARGET DOMAIN
        const targetUrlPath = targetPathForProxy; 

        // Special handling for problematic subdomains
        const isProblematicSubdomain = targetSubdomain === 'cza';
        
        const proxyHeaders = {
            ...req.headers,
            'Host': effectiveTargetDomain, 
            'User-Agent': req.headers['user-agent'] || 'NodeProxy/1.0',
        };
        delete proxyHeaders['connection'];
        delete proxyHeaders['keep-alive'];
        delete proxyHeaders['accept-encoding']; 

        const options = {
            hostname: effectiveTargetDomain, 
            port: 443, 
            path: targetUrlPath,
            method: req.method,
            headers: proxyHeaders,
            timeout: isProblematicSubdomain ? 5000 : 10000, // Shorter timeout for problematic subdomains
        };
        
        const serverAddr = effectiveTargetDomain; 

        const proxyReq = https.request(options, (proxyRes) => {
            
            const headers = proxyRes.headers;
            const status = proxyRes.statusCode;
            
            // Validate that we received a proper HTTP response
            if (!proxyRes.statusCode || !proxyRes.headers) {
                console.error(`Invalid HTTP response from ${effectiveTargetDomain}: Missing status code or headers`);
                if (!res.headersSent) {
                    res.status(502).send('Bad Gateway: Invalid response from upstream server');
                    logRequest('PROXY', 502, clientIp, serverAddr, req.originalUrl, '(Invalid HTTP response)');
                }
                return;
            }
            
            // 1. Remove problematic headers
            delete headers['content-encoding']; 
            delete headers['content-security-policy'];
            delete headers['content-security-policy-report-only'];
            
            // 2. Add CORS headers to allow cross-origin requests
            headers['access-control-allow-origin'] = '*';
            headers['access-control-allow-methods'] = 'GET, POST, PUT, DELETE, OPTIONS';
            headers['access-control-allow-headers'] = 'Content-Type, Authorization, X-Requested-With';
            headers['access-control-allow-credentials'] = 'true';
            
            // 3. Add proxy headers for domain recognition
            headers['x-proxy-host'] = req.get('host');
            headers['x-original-host'] = effectiveTargetDomain;

            const contentType = headers['content-type'] || '';
            const isHtml = contentType.includes('text/html');
            const isJavaScript = contentType.includes('application/javascript') || contentType.includes('text/javascript') || 
                               contentType.includes('application/x-javascript') || req.path.endsWith('.js');
            const isJson = contentType.includes('application/json') || contentType.includes('text/json');
            const isCss = contentType.includes('text/css') || req.path.endsWith('.css');

            if (isHtml) {
                let rawBody = '';
                let firstChunk = true;
                proxyRes.setEncoding('utf8'); 

                proxyRes.on('data', (chunk) => {
                    // Validate first chunk to ensure it's HTTP-like content
                    if (firstChunk) {
                        firstChunk = false;
                        // Check if the response starts with HTML or looks like HTTP content
                        const trimmedChunk = chunk.trim();
                        if (!trimmedChunk.startsWith('<') && 
                            !trimmedChunk.toLowerCase().includes('html') && 
                            !trimmedChunk.toLowerCase().includes('<!doctype')) {
                            console.error(`Invalid HTML response from ${effectiveTargetDomain}: Response doesn't appear to be HTML`);
                            if (!res.headersSent) {
                                res.status(502).send('Bad Gateway: Invalid HTML response from upstream server');
                                logRequest('PROXY', 502, clientIp, serverAddr, req.originalUrl, '(Invalid HTML response)');
                            }
                            proxyReq.destroy();
                            return;
                        }
                    }
                    rawBody += chunk;
                });

                proxyRes.on('end', () => {
                    
                    // a. Remove the CSP meta tag from the HTML body
                    let cleanedBody = rawBody.replace(
                        /<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi,
                        ''
                    );
                    
                    // b. Rewrite URLs using the centralized function
                    cleanedBody = rewriteUrlsInContent(cleanedBody, ROOT_TARGET_DOMAIN, SUBDOMAIN_MAP, DEFAULT_SUBDOMAIN);
                    
                    // c. Inject proxy helper script for domain recognition
                    const proxyHelperScript = `
                        <script>
                            (function() {
                                // Override window.location for proper domain recognition
                                const originalLocation = window.location;
                                const proxyHost = '${req.get('host')}';
                                const originalHost = '${effectiveTargetDomain}';
                                
                                // Create a custom location object
                                const proxyLocation = {
                                    get host() { return proxyHost; },
                                    get hostname() { return proxyHost.split(':')[0]; },
                                    get protocol() { return 'http:'; },
                                    get port() { return proxyHost.split(':')[1] || '3000'; },
                                    get origin() { return 'http://' + proxyHost; },
                                    get href() { return 'http://' + proxyHost + originalLocation.pathname + originalLocation.search + originalLocation.hash; },
                                    get pathname() { return originalLocation.pathname; },
                                    get search() { return originalLocation.search; },
                                    get hash() { return originalLocation.hash; },
                                    toString: function() { return this.href; }
                                };
                                
                                // Override window.location properties
                                Object.defineProperty(window, 'location', {
                                    get: function() { return proxyLocation; },
                                    configurable: true
                                });
                                
                                // Override document.location
                                Object.defineProperty(document, 'location', {
                                    get: function() { return proxyLocation; },
                                    configurable: true
                                });
                                
                                // Override URL constructor to handle relative URLs properly
                                const OriginalURL = window.URL;
                                window.URL = function(url, base) {
                                    if (base) {
                                        // Rewrite base URLs
                                        let rewrittenBase = base;
                                        if (typeof rewrittenBase === 'string') {
                                            rewrittenBase = rewrittenBase.replace(/https?:\\/\\/builds\\.${ROOT_TARGET_DOMAIN.replace(/\./g, '\\.')}/g, '/_builds_');
                                            rewrittenBase = rewrittenBase.replace(/https?:\\/\\/www\\.${ROOT_TARGET_DOMAIN.replace(/\./g, '\\.')}/g, '/_www_');
                                            rewrittenBase = rewrittenBase.replace(/https?:\\/\\/store\\.${ROOT_TARGET_DOMAIN.replace(/\./g, '\\.')}/g, '/_store_');
                                            rewrittenBase = rewrittenBase.replace(/https?:\\/\\/support\\.${ROOT_TARGET_DOMAIN.replace(/\./g, '\\.')}/g, '/_support_');
                                            rewrittenBase = rewrittenBase.replace(/https?:\\/\\/model\\.${ROOT_TARGET_DOMAIN.replace(/\./g, '\\.')}/g, '/_model_');
                                        }
                                        return new OriginalURL(url, rewrittenBase);
                                    }
                                    return new OriginalURL(url, 'http://' + proxyHost);
                                };
                                window.URL.prototype = OriginalURL.prototype;
                                
                                console.log('[Proxy Helper] Domain recognition overridden for:', proxyHost);
                            })();
                        </script>`;
                    
                    // Inject the script before closing head tag or at the beginning of body
                    if (cleanedBody.includes('</head>')) {
                        cleanedBody = cleanedBody.replace('</head>', proxyHelperScript + '</head>');
                    } else if (cleanedBody.includes('<body')) {
                        const bodyMatch = cleanedBody.match(/<body[^>]*>/);
                        if (bodyMatch) {
                            cleanedBody = cleanedBody.replace(bodyMatch[0], bodyMatch[0] + proxyHelperScript);
                        }
                    } else {
                        cleanedBody = proxyHelperScript + cleanedBody;
                    }

                    // Set the response headers (cleaned) and write the modified body
                    headers['content-length'] = Buffer.byteLength(cleanedBody);
                    res.writeHead(status, headers);
                    res.end(cleanedBody);
                    logRequest('PROXY', status, clientIp, serverAddr, req.originalUrl);
                });
            } else if (isJavaScript || isJson || isCss) {
                // For JavaScript, JSON, and CSS content that might contain URLs
                let rawBody = '';
                proxyRes.setEncoding('utf8');
                
                proxyRes.on('data', (chunk) => {
                    rawBody += chunk;
                });
                
                proxyRes.on('end', () => {
                    // Rewrite URLs in JavaScript, JSON, and CSS content
                    let rewrittenBody = rewriteUrlsInContent(rawBody, ROOT_TARGET_DOMAIN, SUBDOMAIN_MAP, DEFAULT_SUBDOMAIN);
                    
                    headers['content-length'] = Buffer.byteLength(rewrittenBody);
                    res.writeHead(status, headers);
                    res.end(rewrittenBody);
                    logRequest('PROXY', status, clientIp, serverAddr, req.originalUrl);
                });
                
                proxyRes.on('error', (err) => {
                    console.error(`Error in ${contentType} response from ${effectiveTargetDomain}: ${err.message}`);
                    if (!res.headersSent) {
                        res.status(502).send('Bad Gateway: Error in upstream response');
                        logRequest('PROXY', 502, clientIp, serverAddr, req.originalUrl, `(Response error: ${err.message})`);
                    }
                });
            } else {
                // For other content types (images, fonts, etc.), forward as-is
                let responseStarted = false;
                
                proxyRes.on('data', (chunk) => {
                    if (!responseStarted) {
                        responseStarted = true;
                        // For non-text content, we'll be more lenient but still log suspicious responses
                        if (chunk.length > 0 && chunk[0] < 32 && chunk[0] !== 9 && chunk[0] !== 10 && chunk[0] !== 13) {
                            console.warn(`Warning: Non-text response from ${effectiveTargetDomain} contains non-printable characters at start`);
                        }
                        res.writeHead(status, headers);
                    }
                    res.write(chunk);
                });
                
                proxyRes.on('end', () => {
                    if (!responseStarted) {
                        res.writeHead(status, headers);
                    }
                    res.end();
                    logRequest('PROXY', status, clientIp, serverAddr, req.originalUrl);
                });
                
                proxyRes.on('error', (err) => {
                    console.error(`Error in non-text response from ${effectiveTargetDomain}: ${err.message}`);
                    if (!res.headersSent) {
                        res.status(502).send('Bad Gateway: Error in upstream response');
                        logRequest('PROXY', 502, clientIp, serverAddr, req.originalUrl, `(Response error: ${err.message})`);
                    }
                });
            }
        });

        // Handle proxy request errors (e.g., connection issues)
        proxyReq.on('error', (e) => {
            console.error(`Problem with proxy request to ${effectiveTargetDomain}: ${e.message}`);
            if (!res.headersSent) {
                // Provide more specific error messages based on error type
                let errorMessage = `Error connecting to ${effectiveTargetDomain}`;
                let statusCode = 500;
                
                if (e.code === 'ENOTFOUND') {
                    errorMessage = `Domain not found: ${effectiveTargetDomain}`;
                    statusCode = 502;
                } else if (e.code === 'ECONNREFUSED') {
                    errorMessage = `Connection refused by ${effectiveTargetDomain}`;
                    statusCode = 502;
                } else if (e.code === 'ETIMEDOUT') {
                    errorMessage = `Request timeout to ${effectiveTargetDomain}`;
                    statusCode = 504;
                } else if (e.message.includes('Parse Error')) {
                    // Special handling for cza subdomain parsing errors
                    if (isProblematicSubdomain) {
                        console.log(`[FALLBACK] CZA subdomain returned parse error, serving empty response`);
                        res.status(204).send(); // No Content
                        logRequest('PROXY', 204, clientIp, serverAddr, req.originalUrl, '(Parse error - empty response)');
                        return;
                    }
                    errorMessage = `Invalid response from ${effectiveTargetDomain}`;
                    statusCode = 502;
                }
                
                res.status(statusCode).send(errorMessage);
                logRequest('PROXY', statusCode, clientIp, serverAddr, req.originalUrl, `(Error: ${e.message})`);
            }
        });

        // Handle timeout specifically
        proxyReq.on('timeout', () => {
            console.error(`Timeout for proxy request to ${effectiveTargetDomain}`);
            if (!res.headersSent) {
                res.status(504).send(`Gateway timeout: Request to ${effectiveTargetDomain} timed out`);
                logRequest('PROXY', 504, clientIp, serverAddr, req.originalUrl, '(Timeout)');
            }
            proxyReq.destroy();
        });

        // Pipe request body if applicable
        const methodsWithBody = ['POST', 'PUT', 'PATCH'];
        if (methodsWithBody.includes(req.method.toUpperCase())) {
            req.pipe(proxyReq, { end: true });
        } else {
            proxyReq.end();
        }
    }
});

// Start the server
const server = app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
    console.log(`\n--- Proxy Routes ---`);
    console.log(`- Base (www): http://localhost:${PORT}/ (Proxies to www.${ROOT_TARGET_DOMAIN})`);
    console.log(`- Store: http://localhost:${PORT}/_store_/ (Proxies to store.${ROOT_TARGET_DOMAIN})`);
    console.log(`- Support: http://localhost:${PORT}/_support_/ (Proxies to support.${ROOT_TARGET_DOMAIN})`);
    console.log(`--------------------`);
    console.log(`\nTo test local content, make sure files exist in the 'static/' folder.`);

    // WebSocket Server Initialization (Conditional)
    if (IS_DEV_MODE) {
        wss = new ws.WebSocketServer({ server });
        wss.on('connection', (socket) => {
            sockets.push(socket);
            socket.on('close', () => {
                sockets = sockets.filter(s => s !== socket);
            });
        });
        console.log(`[HMR] WebSocket server listening on port ${PORT}.`);
    }
});
