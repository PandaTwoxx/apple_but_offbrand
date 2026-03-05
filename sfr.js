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
const TARGET_DOMAIN = 'www.apple.com'; // Note: No protocol here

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
        // Watch the static directory for changes. The 'recursive: true' option was removed
        // because it caused the ERR_FEATURE_UNAVAILABLE_ON_PLATFORM crash on this system.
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

    // Special-case: Apple font helper endpoint returns HTML, which
    // breaks strict MIME checking when treated as a stylesheet.
    // Serve a tiny, valid CSS file instead to silence the warning.
    if (req.path.startsWith('/wss/fonts')) {
        const css = '/* SF Pro fonts disabled in local proxy; falling back to system fonts. */';
        res.writeHead(200, {
            'Content-Type': 'text/css',
            'Content-Length': Buffer.byteLength(css),
        });
        res.end(css);
        logRequest('LOCAL', 200, clientIp, localServerIp, req.originalUrl, '(Synthetic CSS for /wss/fonts)');
        return;
    }

    // Clean the request path for file lookup
    let requestPath = req.path;
    let staticFilePath = null;

    // Determine the expected static file path based on the URL
    if (requestPath === '/') {
        staticFilePath = path.join(STATIC_DIR, 'index.html');
    } else {
        // Remove leading slash. Example: /styles/main.css -> styles/main.css
        let cleanPath = requestPath.substring(1);
        
        // If the path has no extension, assume it's an .html file (for clean URLs like /local)
        if (!path.extname(cleanPath) && cleanPath.indexOf('.') === -1) {
            cleanPath += '.html';
        }
        
        staticFilePath = path.join(STATIC_DIR, cleanPath);
    }

    // 1. CHECK FOR LOCAL STATIC FILE
    try {
        // Use fs.promises.access to check if the file exists (F_OK)
        await fs.access(staticFilePath, fs.constants.F_OK);

        // If no error is thrown, the file exists
        
        const fileExt = path.extname(staticFilePath).toLowerCase();
        
        if (fileExt === '.html') {
            // Read the HTML content
            let htmlContent = await fs.readFile(staticFilePath, 'utf8');

            // --- Hot Reload Script Injection (Conditional) ---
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

                // Inject the script before the closing </body> tag or append it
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
        // File does not exist locally (ENOENT) or other file system error
        if (error.code !== 'ENOENT') {
            console.error('FS Error during static file check:', error);
        }

        // 2. PROXY TO TARGET DOMAIN (apple.com)
        const targetUrlPath = req.originalUrl;
        
        // Prepare headers: Forward necessary client headers, but clean up connection-specific headers
        const proxyHeaders = {
            ...req.headers,
            'Host': TARGET_DOMAIN, 
            'User-Agent': req.headers['user-agent'] || 'NodeProxy/1.0',
        };

        // Remove connection-specific headers that confuse the proxy target
        delete proxyHeaders['connection'];
        delete proxyHeaders['keep-alive'];
        // Remove compression headers, as we need to modify the HTML body later
        delete proxyHeaders['accept-encoding']; 


        const options = {
            hostname: TARGET_DOMAIN,
            port: 443, // Target uses HTTPS
            path: targetUrlPath,
            method: req.method,
            headers: proxyHeaders, // Use cleaned headers
        };
        
        // Server address is the target domain for proxy requests
        const serverAddr = TARGET_DOMAIN; 

        const proxyReq = https.request(options, (proxyRes) => {
            
            // --- Content Modification and Header Cleanup ---
            const headers = proxyRes.headers;
            const status = proxyRes.statusCode;
            
            // 1. Critical fix for decoding failures: Remove the encoding header
            delete headers['content-encoding']; 

            // 2. Fix for CSP issues
            delete headers['content-security-policy'];
            delete headers['content-security-policy-report-only'];

            // 3. Check if the content is HTML that needs body modification
            const isHtml = headers['content-type'] && headers['content-type'].includes('text/html');

            if (isHtml) {
                // Buffer the entire response body
                let rawBody = '';
                // Ensure data is treated as text for replacement (assuming UTF-8)
                proxyRes.setEncoding('utf8'); 

                proxyRes.on('data', (chunk) => {
                    rawBody += chunk;
                });

                proxyRes.on('end', () => {
                    // Remove the CSP meta tag from the HTML body (case-insensitive regex)
                    let cleanedBody = rawBody.replace(
                        /<meta[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/gi,
                        ''
                    );

                    // Also strip problematic font stylesheet links that point to /wss/fonts
                    cleanedBody = cleanedBody.replace(
                        /<link[^>]+href=["']\/wss\/fonts\?families=[^"']*["'][^>]*>/gi,
                        ''
                    );
                    
                    // Set the response headers (cleaned) and write the modified body
                    // We must update Content-Length since the body size has changed
                    headers['content-length'] = Buffer.byteLength(cleanedBody);
                    res.writeHead(status, headers);
                    res.end(cleanedBody);
                    logRequest('PROXY', status, clientIp, serverAddr, req.originalUrl);
                });
            } else {
                // For non-HTML content (CSS, JS, images, etc.), just forward headers and pipe data
                res.writeHead(status, headers);
                proxyRes.pipe(res, { end: true });
                logRequest('PROXY', status, clientIp, serverAddr, req.originalUrl);
            }
        });

        // Handle proxy request errors (e.g., connection issues)
        proxyReq.on('error', (e) => {
            console.error(`Problem with proxy request: ${e.message}`);
            // Only send error response if headers haven't already been sent
            if (!res.headersSent) {
                res.status(500).send(`Error connecting to ${TARGET_DOMAIN}: ${e.message}`);
                logRequest('PROXY', 500, clientIp, serverAddr, req.originalUrl, `(Error: ${e.message})`);
            }
        });

        // Only pipe the body for methods that expect one (POST/PUT/PATCH)
        const methodsWithBody = ['POST', 'PUT', 'PATCH'];
        if (methodsWithBody.includes(req.method.toUpperCase())) {
            req.pipe(proxyReq, { end: true });
        } else {
            // For GET, HEAD, DELETE, etc., just end the request to send the headers immediately
            proxyReq.end();
        }
    }
});

// Start the server
const server = app.listen(PORT, () => {
    console.log(`Server is running on http://localhost:${PORT}`);
    console.log(`\nTo test local content, make sure files exist in the 'static/' folder.`);
    console.log(`- Try http://localhost:${PORT}/local (looks for static/local.html)`);
    console.log(`- Try http://localhost:${PORT}/file.txt (looks for static/file.txt)`);
    console.log(`- Try http://localhost:${PORT}/ (proxies to apple.com)`);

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
