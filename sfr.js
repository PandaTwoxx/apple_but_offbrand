// This script requires the 'express' and 'ws' packages.
// Install them using: npm install express ws

const express = require('express');
const path = require('path');
const fs = require('fs/promises');
const fsWatch = require('fs'); // Use non-promises version for watching
const https = require('https'); 
const ws = require('ws'); // New: Import WebSocket library

const app = express();
const PORT = 3000;
const STATIC_DIR = path.join(__dirname, 'static');

// --- Configuration ---
const ROOT_TARGET_DOMAIN = 'crazygames.com'; 
const DEFAULT_SUBDOMAIN = 'www';

// Define the subdomains to handle and their path prefix mapping (e.g., /_store_/ -> store.apple.com)
const SUBDOMAIN_MAP = {
    'www': 'www',
    'store': 'store',
    'support': 'support',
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


// Middleware to handle all incoming requests
app.use(async (req, res) => {
    // Get client and server IP addresses
    const clientIp = req.ip || req.connection.remoteAddress;
    const localServerIp = req.socket.localAddress;
    
    // The original path requested by the client (used for local file lookup)
    const originalRequestPath = req.path;

    // --- Subdomain Path Routing Logic ---
    let targetSubdomain = DEFAULT_SUBDOMAIN;
    let targetPathForProxy = originalRequestPath; // Default: use the full path

    // Check for the pattern /_subdomain_/ at the start of the path
    // E.g., /_store_/iphone -> match[1]='store', match[2]='/iphone'
    // E.g., /_www_/ -> match[1]='www', match[2]='/'
    const subdomainMatch = originalRequestPath.match(/^\/_(.+?)_(\/.*|$)/i);
    
    if (subdomainMatch) {
        const requestedPrefix = subdomainMatch[1].toLowerCase(); 
        const remainingPath = subdomainMatch[2]; 

        if (SUBDOMAIN_MAP[requestedPrefix]) {
            targetSubdomain = SUBDOMAIN_MAP[requestedPrefix];
            targetPathForProxy = remainingPath || '/'; // Use the path after the prefix
        }
        // If it's an unrecognized prefix, we let it fall through and treat the full path
        // as a local file request (which is the desired behavior for unknown paths).
    }

    const effectiveTargetDomain = `${targetSubdomain}.${ROOT_TARGET_DOMAIN}`;
    // End Subdomain Logic
    
    // Clean the original request path for local file lookup (no change from previous versions)
    let staticFilePath = null;

    if (originalRequestPath === '/') {
        // If the path is root, assume index.html
        staticFilePath = path.join(STATIC_DIR, 'index.html');
    } else {
        // Remove leading slash.
        let cleanPath = originalRequestPath.substring(1);
        
        // If the path has no extension, assume it's an .html file
        if (!path.extname(cleanPath) && cleanPath.indexOf('.') === -1) {
            cleanPath += '.html';
        }
        
        staticFilePath = path.join(STATIC_DIR, cleanPath);
    }

    // 1. CHECK FOR LOCAL STATIC FILE
    try {
        // Use fs.promises.access to check if the file exists (F_OK)
        await fs.access(staticFilePath, fs.constants.F_OK);

        // If no error is thrown, the file exists (serving static content...)
        
        const fileExt = path.extname(staticFilePath).toLowerCase();
        
        if (fileExt === '.html') {
            // ... (HTML serving logic, including HMR injection) ...
            let htmlContent = await fs.readFile(staticFilePath, 'utf8');

            if (IS_DEV_MODE) {
                const reloadScript = `
                    <script>
                        // Connect to WebSocket server running on the same host/port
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
            // Serve non-HTML files directly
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
        // File does not exist locally (ENOENT). Proceed to proxy.
        if (error.code !== 'ENOENT') {
            console.error('FS Error during static file check:', error);
        }

        // 2. PROXY TO TARGET DOMAIN (e.g., store.apple.com)
        const targetUrlPath = targetPathForProxy; // Use the path *without* the /_prefix_/

        // Prepare headers: Forward necessary client headers, but clean up connection-specific headers
        const proxyHeaders = {
            ...req.headers,
            // The upstream Host header must match the effective target domain (e.g., 'store.apple.com')
            'Host': effectiveTargetDomain, 
            'User-Agent': req.headers['user-agent'] || 'NodeProxy/1.0',
        };

        // Remove connection-specific headers that confuse the proxy target
        delete proxyHeaders['connection'];
        delete proxyHeaders['keep-alive'];
        delete proxyHeaders['accept-encoding']; 

        const options = {
            hostname: effectiveTargetDomain, // Use the effective target domain for the connection
            port: 443, // Target uses HTTPS
            path: targetUrlPath,
            method: req.method,
            headers: proxyHeaders, // Use cleaned headers
        };
        
        const serverAddr = effectiveTargetDomain; 

        const proxyReq = https.request(options, (proxyRes) => {
            
            // --- Content Modification and Header Cleanup ---
            const headers = proxyRes.headers;
            const status = proxyRes.statusCode;
            
            // 1. Remove problematic headers
            delete headers['content-encoding']; 
            delete headers['content-security-policy'];
            delete headers['content-security-policy-report-only'];

            // 2. Check if the content is HTML that needs body modification
            const isHtml = headers['content-type'] && headers['content-type'].includes('text/html');

            if (isHtml) {
                let rawBody = '';
                proxyRes.setEncoding('utf8'); 

                proxyRes.on('data', (chunk) => {
                    rawBody += chunk;
                });

                proxyRes.on('end', () => {
                    
                    // a. Remove the CSP meta tag from the HTML body
                    let cleanedBody = rawBody.replace(
                        /<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi,
                        ''
                    );
                    
                    // b. --- URL Rewriting: Replace all known full domain URLs with their /_prefix_/ route ---
                    for (const prefix in SUBDOMAIN_MAP) {
                        const subdomain = SUBDOMAIN_MAP[prefix];
                        const fullDomain = `${subdomain}.${ROOT_TARGET_DOMAIN}`;
                        
                        // Regex to match protocol + full domain + trailing slash (e.g., (https://|//)store.apple.com/)
                        const domainRegex = new RegExp(`(https?:\\/\\/|\\/\\/)${fullDomain.replace(/\./g, '\\.')}\\/`, 'gi');
                        
                        // Replacement: /_prefix_/ (e.g., /_store_/)
                        const replacement = `/_${prefix}_/`;
                        
                        cleanedBody = cleanedBody.replace(domainRegex, replacement);
                    }
                    // --------------------------------------------------------------------------

                    // Set the response headers (cleaned) and write the modified body
                    headers['content-length'] = Buffer.byteLength(cleanedBody);
                    res.writeHead(status, headers);
                    res.end(cleanedBody);
                    logRequest('PROXY', status, clientIp, serverAddr, req.originalUrl);
                });
            } else {
                // For non-HTML content, just forward headers and pipe data
                res.writeHead(status, headers);
                proxyRes.pipe(res, { end: true });
                logRequest('PROXY', status, clientIp, serverAddr, req.originalUrl);
            }
        });

        // Handle proxy request errors (e.g., connection issues)
        proxyReq.on('error', (e) => {
            console.error(`Problem with proxy request to ${effectiveTargetDomain}: ${e.message}`);
            if (!res.headersSent) {
                res.status(500).send(`Error connecting to ${effectiveTargetDomain}: ${e.message}`);
                logRequest('PROXY', 500, clientIp, serverAddr, req.originalUrl, `(Error: ${e.message})`);
            }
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
